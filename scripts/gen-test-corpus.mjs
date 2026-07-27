#!/usr/bin/env node
// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Generates the local test corpus with ffmpeg — see PLAN §7.
 *
 * Every integration test in this repo runs against these files served from a
 * local static server. We never test against third-party sites: it is flaky,
 * rude, and unshippable in CI.
 *
 * The output (test-corpus/) is gitignored; this script is the committed source
 * of truth. It is deterministic — same ffmpeg flags, same synthetic sources.
 *
 * Every ffmpeg invocation runs with its working directory set to the target
 * folder and uses bare relative output names. This matters: the DASH and fMP4
 * muxers resolve `initialization=` / `media=` template names against the process
 * CWD, not against the manifest's directory, so passing absolute output paths
 * scatters segments next to wherever you happened to run the script and leaves
 * manifests pointing at files that aren't beside them.
 *
 * Usage:
 *   pnpm corpus                    # generate whatever is missing
 *   pnpm corpus -- --force         # regenerate from scratch
 *   pnpm corpus -- --duration 10   # shorter sources, faster CI
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CORPUS = join(ROOT, 'test-corpus');

const argv = process.argv.slice(2);
const FORCE = argv.includes('--force');
const durationIndex = argv.indexOf('--duration');
const DURATION = durationIndex === -1 ? 30 : Number(argv[durationIndex + 1]);

if (!Number.isFinite(DURATION) || DURATION <= 0) {
  console.error('--duration must be a positive number of seconds');
  process.exit(2);
}

const FFMPEG = process.env.FFMPEG ?? 'ffmpeg';

/** Flattens `['-flag', 'value']` groups into a flat argv slice. */
const args = (...parts) => parts.flat();

/** Synthetic sources: a moving test pattern plus a 440 Hz tone. License-clean. */
const VIDEO_IN = ['-f', 'lavfi', '-i', `testsrc=duration=${DURATION}:size=1280x720:rate=30`];
const AUDIO_IN = ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${DURATION}`];
const H264 = ['-c:v', 'libx264', '-preset', 'veryfast'];
const AAC = ['-c:a', 'aac'];
const VOD_HLS = ['-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod'];
const VOD_DASH = ['-f', 'dash', '-seg_duration', '4', '-use_template', '1', '-use_timeline', '1'];

function ffmpeg(label, ffmpegArgs, cwd) {
  const result = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...ffmpegArgs], {
    cwd,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (result.error?.code === 'ENOENT') {
    console.error(
      `ffmpeg not found (tried "${FFMPEG}"). Install it, or set FFMPEG=/path/to/ffmpeg.`,
    );
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`\nffmpeg failed while generating "${label}" (exit ${result.status})`);
    process.exit(1);
  }
}

/**
 * Each entry documents the parser edge case it exists to exercise, and declares
 * the files it must produce so a silently-incomplete run fails loudly.
 */
const TARGETS = [
  {
    name: 'progressive',
    covers: 'plain MP4 over HTTP; the no-manifest path and Range-request resume',
    // Detection only treats a video/* response as progressive above 512 KB
    // (PROGRESSIVE_MIN_BYTES). testsrc compresses so well that a default-quality
    // clip lands under that at short --duration values, so the bitrate is pinned
    // high enough that this fixture always exercises the rule it exists for.
    expect: [{ file: 'clip.mp4', minBytes: 512 * 1024 }],
    args: () =>
      args(
        VIDEO_IN,
        AUDIO_IN,
        H264,
        ['-b:v', '1500k', '-minrate', '1500k', '-maxrate', '1500k', '-bufsize', '3000k'],
        AAC,
        ['-movflags', '+faststart'],
        ['clip.mp4'],
      ),
  },
  {
    name: 'hls-single',
    covers: 'single-variant media playlist, MPEG-TS segments, EXT-X-ENDLIST',
    expect: ['index.m3u8', 'seg_000.ts'],
    args: () =>
      args(
        VIDEO_IN,
        AUDIO_IN,
        H264,
        AAC,
        VOD_HLS,
        ['-hls_segment_filename', 'seg_%03d.ts'],
        ['index.m3u8'],
      ),
  },
  {
    name: 'hls-multi',
    covers: 'master playlist: three EXT-X-STREAM-INF variants, audio muxed into each',
    expect: ['master.m3u8', 'stream_0.m3u8', 'stream_1.m3u8', 'stream_2.m3u8'],
    args: () =>
      args(
        VIDEO_IN,
        AUDIO_IN,
        [
          '-filter_complex',
          '[0:v]split=3[v1][v2][v3];' +
            '[v1]scale=w=640:h=360[v1out];' +
            '[v2]scale=w=1280:h=720[v2out];' +
            '[v3]scale=w=1920:h=1080[v3out]',
        ],
        ['-map', '[v1out]', '-c:v:0', 'libx264', '-b:v:0', '800k'],
        ['-map', '[v2out]', '-c:v:1', 'libx264', '-b:v:1', '2400k'],
        ['-map', '[v3out]', '-c:v:2', 'libx264', '-b:v:2', '5000k'],
        ['-preset', 'veryfast'],
        // Input 0 is video-only and already consumed by -filter_complex, so the
        // audio maps must reference input 1 explicitly.
        ['-map', '1:a', '-map', '1:a', '-map', '1:a', '-c:a', 'aac', '-b:a', '128k'],
        VOD_HLS,
        ['-var_stream_map', 'v:0,a:0 v:1,a:1 v:2,a:2'],
        ['-master_pl_name', 'master.m3u8'],
        ['-hls_segment_filename', 'stream_%v_%03d.ts'],
        ['stream_%v.m3u8'],
      ),
  },
  {
    name: 'hls-audio-group',
    covers: 'EXT-X-MEDIA alternate audio rendition; video variants reference it via AUDIO=',
    expect: ['master.m3u8', 'stream_0.m3u8', 'stream_1.m3u8', 'stream_en.m3u8'],
    args: () =>
      args(
        VIDEO_IN,
        AUDIO_IN,
        [
          '-filter_complex',
          '[0:v]split=2[v1][v2];[v1]scale=w=640:h=360[v1out];[v2]scale=w=1280:h=720[v2out]',
        ],
        ['-map', '[v1out]', '-c:v:0', 'libx264', '-b:v:0', '800k'],
        ['-map', '[v2out]', '-c:v:1', 'libx264', '-b:v:1', '2400k'],
        ['-preset', 'veryfast'],
        ['-map', '1:a', '-c:a', 'aac', '-b:a', '128k'],
        VOD_HLS,
        // Putting audio in its own group is what makes ffmpeg emit EXT-X-MEDIA
        // and an AUDIO="…" attribute on each EXT-X-STREAM-INF.
        ['-var_stream_map', 'v:0,agroup:aud v:1,agroup:aud a:0,agroup:aud,default:yes,name:en'],
        ['-master_pl_name', 'master.m3u8'],
        ['-hls_segment_filename', 'stream_%v_%03d.ts'],
        ['stream_%v.m3u8'],
      ),
  },
  {
    name: 'hls-fmp4',
    covers: 'EXT-X-MAP init segment + fMP4 (.m4s) segments — the no-native-host fallback',
    expect: ['index.m3u8', 'init.mp4', 'seg_000.m4s'],
    args: () =>
      args(
        VIDEO_IN,
        AUDIO_IN,
        H264,
        AAC,
        VOD_HLS,
        ['-hls_segment_type', 'fmp4'],
        ['-hls_fmp4_init_filename', 'init.mp4'],
        ['-hls_segment_filename', 'seg_%03d.m4s'],
        ['index.m3u8'],
      ),
  },
  {
    name: 'hls-byterange',
    covers: 'EXT-X-BYTERANGE against a single-file stream, including omitted offsets',
    expect: ['index.m3u8', 'stream.ts'],
    args: () =>
      args(
        VIDEO_IN,
        AUDIO_IN,
        H264,
        AAC,
        VOD_HLS,
        ['-hls_flags', 'single_file'],
        ['-hls_segment_filename', 'stream.ts'],
        ['index.m3u8'],
      ),
  },
  {
    name: 'dash',
    covers: 'separate audio/video Representations + SegmentTemplate — needs muxing to play',
    expect: ['manifest.mpd', 'init-stream0.m4s', 'init-stream1.m4s'],
    args: () =>
      args(VIDEO_IN, AUDIO_IN, ['-map', '0:v', '-map', '1:a'], H264, AAC, VOD_DASH, [
        'manifest.mpd',
      ]),
  },
  {
    name: 'dash-multi',
    covers: 'multi-Representation AdaptationSet; variant selection across bitrates',
    expect: ['manifest.mpd', 'init-stream0.m4s', 'init-stream1.m4s', 'init-stream2.m4s'],
    args: () =>
      args(
        VIDEO_IN,
        AUDIO_IN,
        ['-map', '0:v', '-map', '0:v', '-map', '1:a'],
        ['-s:v:0', '640x360', '-b:v:0', '800k'],
        ['-s:v:1', '1280x720', '-b:v:1', '2400k'],
        H264,
        AAC,
        ['-adaptation_sets', 'id=0,streams=v id=1,streams=a'],
        VOD_DASH,
        ['manifest.mpd'],
      ),
  },
];

console.log(`Generating test corpus (${DURATION}s sources) into ${CORPUS}\n`);

let generated = 0;
for (const target of TARGETS) {
  const dir = join(CORPUS, target.name);
  if (existsSync(dir)) {
    if (!FORCE) {
      console.log(`  --  ${target.name} (exists; --force to regenerate)`);
      continue;
    }
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
  console.log(`  ..  ${target.name} — ${target.covers}`);
  ffmpeg(target.name, target.args(), dir);

  // A manifest whose segments went somewhere else is worse than no corpus at
  // all: the failure would surface much later as a confusing parser test.
  const produced = new Set(readdirSync(dir));
  const problems = [];
  for (const entry of target.expect) {
    const { file, minBytes } = typeof entry === 'string' ? { file: entry, minBytes: 0 } : entry;
    if (!produced.has(file)) {
      problems.push(`missing ${file}`);
      continue;
    }
    const size = statSync(join(dir, file)).size;
    if (minBytes && size < minBytes) {
      problems.push(`${file} is ${size} bytes, needs at least ${minBytes}`);
    }
  }
  if (problems.length > 0) {
    console.error(
      `\n${target.name}: ffmpeg reported success but the output is wrong:\n` +
        problems.map((problem) => `  - ${problem}`).join('\n') +
        `\nin ${dir}\nGot: ${[...produced].join(', ') || '(nothing)'}`,
    );
    process.exit(1);
  }
  console.log(`  ok  ${target.name} (${produced.size} files)`);
  generated++;
}

console.log(`\nDone — ${generated} target(s) generated.`);
