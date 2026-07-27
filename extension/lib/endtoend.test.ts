/**
 * M5 acceptance, end to end.
 *
 * "A DASH source with separate audio/video produces one MP4 with both streams,
 * verified via ffprobe in a test."
 *
 * This runs the real chain: parse the manifest, download every segment through
 * the scheduler over HTTP, concatenate each track, hand the paths to the *real*
 * `sluice-host` binary over the real stdio protocol, and ffprobe the result.
 *
 * The only things stubbed are the browser APIs that have no Node equivalent —
 * the offscreen document's `Blob` assembly becomes a file write, and
 * `chrome.downloads` becomes the same. Everything downstream of that, which is
 * where the interesting failures live, is genuine.
 *
 * Skipped without the corpus, Go, or ffmpeg.
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORPUS_DIR, startCorpusServer } from '../../scripts/corpus-server.mjs';
import { DownloadScheduler, MemorySegmentStore, createJob } from '@sluice/engine';
import type { Job } from '@sluice/engine';
import { fetchSegment, planTracks } from './jobs';
import { resolveMedia, resolveVariant } from './resolve';
import { chooseStrategy, stagingExtension } from './finalize';
import { shapeOf } from './deliver';
import type { DetectedMedia } from './types';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOST_DIR = join(ROOT, 'native-host');

function commandExists(command: string, args: string[]): boolean {
  const result = spawnSync(command, args, { stdio: 'ignore' });
  return !result.error && result.status === 0;
}

const HAS_CORPUS = existsSync(CORPUS_DIR);
const HAS_GO = commandExists('go', ['version']);
const HAS_FFMPEG = commandExists('ffmpeg', ['-version']);
const HAS_FFPROBE = commandExists('ffprobe', ['-version']);
const CAN_RUN = HAS_CORPUS && HAS_GO && HAS_FFMPEG && HAS_FFPROBE;

const CONTEXT = {
  referer: 'https://example.invalid/watch',
  origin: 'https://example.invalid',
  userAgent: null,
  extraHeaders: {},
  cookieStoreId: null,
};

type Server = Awaited<ReturnType<typeof startCorpusServer>>;

/** Frames a message the way the browser's native messaging layer does. */
function frame(message: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(payload.length);
  return Buffer.concat([prefix, payload]);
}

/** Decodes every complete frame in a buffer. */
function unframe(buffer: Buffer): unknown[] {
  const messages: unknown[] = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const length = buffer.readUInt32LE(offset);
    if (offset + 4 + length > buffer.length) break;
    messages.push(JSON.parse(buffer.subarray(offset + 4, offset + 4 + length).toString('utf8')));
    offset += 4 + length;
  }
  return messages;
}

/**
 * Speaks the real protocol to the real binary, exactly as the browser would.
 */
function talkToHost(
  hostPath: string,
  outputRoots: string,
  messages: unknown[],
): Promise<{ received: unknown[]; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child: ChildProcessWithoutNullStreams = spawn(hostPath, ['serve'], {
      env: { ...process.env, SLUICE_OUTPUT_ROOTS: outputRoots },
    });

    const stdout: Buffer[] = [];
    const stderr: string[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
    child.on('error', reject);
    child.on('close', () => {
      resolve({ received: unframe(Buffer.concat(stdout)), stderr: stderr.join('') });
    });

    for (const message of messages) child.stdin.write(frame(message));
    // Closing stdin is how the browser signals the port is gone. The host
    // finishes work already in flight rather than abandoning it.
    child.stdin.end();
  });
}

function ffprobeStreams(file: string): string[] {
  const result = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', file],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`ffprobe failed: ${result.stderr}`);
  const parsed = JSON.parse(result.stdout) as { streams: { codec_type: string }[] };
  return parsed.streams.map((stream) => stream.codec_type);
}

function detected(url: string, kind: DetectedMedia['kind']): DetectedMedia {
  return {
    id: 'e2e',
    kind,
    source: 'network',
    reason: 'test',
    pageUrl: 'https://example.invalid/watch',
    url,
    title: 'End to end',
    contentType: null,
    contentLength: null,
    detectedAt: 0,
    requestContext: CONTEXT,
  };
}

/** Downloads every track of a job into the store. */
async function download(job: Job, store: MemorySegmentStore): Promise<void> {
  const result = await new DownloadScheduler(store, fetchSegment).run(job);
  expect(result.state, result.error?.message).toBe('completed');
}

/**
 * Stands in for the offscreen document plus `chrome.downloads`: concatenates a
 * track's segments and writes them where the host can read them.
 */
async function stage(
  store: MemorySegmentStore,
  job: Job,
  outputDir: string,
): Promise<{ path: string; kind: 'video' | 'audio' | 'muxed' }[]> {
  const shapes = shapeOf(job);
  const staged: { path: string; kind: 'video' | 'audio' | 'muxed' }[] = [];

  for (const [index, track] of job.tracks.entries()) {
    const shape = shapes[index]!;
    const parts = await store.parts(job.id, track.trackId);
    expect(parts.length, `${track.trackId} has segments`).toBeGreaterThan(0);

    const path = join(
      outputDir,
      `${track.trackId}.${stagingExtension(shape.format, shape.contentType)}`,
    );
    writeFileSync(path, Buffer.concat(parts.map((part) => Buffer.from(part as Uint8Array))));
    staged.push({ path, kind: track.contentType === 'muxed' ? 'muxed' : track.contentType });
  }
  return staged;
}

function jobOf(tracks: ReturnType<typeof planTracks>): Job {
  return createJob({
    id: 'e2e-job',
    title: 'End to end',
    pageUrl: 'https://example.invalid/watch',
    requestContext: CONTEXT,
    createdAt: 0,
    tracks,
  });
}

describe.skipIf(!CAN_RUN)('detect → download → mux → playable file', () => {
  let server: Server;
  let hostPath: string;
  let workspace: string;

  beforeAll(async () => {
    server = await startCorpusServer();
    workspace = await mkdtemp(join(tmpdir(), 'sluice-e2e-'));

    hostPath = join(workspace, process.platform === 'win32' ? 'sluice-host.exe' : 'sluice-host');
    const build = spawnSync('go', ['build', '-o', hostPath, '.'], {
      cwd: HOST_DIR,
      encoding: 'utf8',
    });
    if (build.status !== 0) throw new Error(`building the host failed: ${build.stderr}`);
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  // The M5 acceptance criterion, verbatim.
  it('turns a DASH source with separate tracks into one MP4 with both streams', async () => {
    const store = new MemorySegmentStore();
    const item = await resolveMedia(
      detected(server.url('dash/manifest.mpd'), 'dash'),
      fetchManifest,
    );
    const video = item.variants.find((variant) => variant.contentType === 'video')!;

    const tracks = planTracks(item, video);
    expect(tracks).toHaveLength(2);

    // Two tracks and a host available means the strategy must be a mux.
    expect(chooseStrategy(shapeOf(jobOf(tracks)), true).kind).toBe('mux');

    const job = jobOf(tracks);
    await download(job, store);

    const outputDir = join(workspace, 'dash');
    mkdirSync(outputDir, { recursive: true });
    const staged = await stage(store, job, outputDir);
    expect(staged).toHaveLength(2);

    const outputPath = join(outputDir, 'final.mp4');
    const { received, stderr } = await talkToHost(hostPath, outputDir, [
      { type: 'hello', version: '1.0.0' },
      {
        type: 'mux',
        jobId: job.id,
        inputs: staged,
        container: 'mp4',
        transcode: null,
        outputPath,
        durationSec: 8,
        deleteInputs: true,
      },
    ]);

    const errors = received.filter((message) => (message as { type: string }).type === 'error');
    expect(errors, `host stderr: ${stderr}`).toEqual([]);

    const done = received.find((message) => (message as { type: string }).type === 'done') as
      { outputPath: string; bytes: number } | undefined;
    expect(done, `no done message; got ${JSON.stringify(received)}`).toBeDefined();
    expect(done!.bytes).toBeGreaterThan(0);

    // The actual acceptance check.
    const streams = ffprobeStreams(outputPath);
    expect(streams.toSorted()).toEqual(['audio', 'video']);

    // The host was asked to clean up, and the mux succeeded.
    for (const { path } of staged) expect(existsSync(path)).toBe(false);
  }, 180_000);

  it('turns an HLS MPEG-TS stream into a playable MP4', async () => {
    const store = new MemorySegmentStore();
    const item = await resolveMedia(
      detected(server.url('hls-single/index.m3u8'), 'hls'),
      fetchManifest,
    );
    const variant = await resolveVariant(item, item.variants[0]!, fetchManifest);

    const job = jobOf(planTracks(item, variant));
    await download(job, store);

    // MPEG-TS cannot be concatenated into a valid MP4, so this must need a mux.
    const shapes = shapeOf(job);
    expect(shapes[0]?.format).toBe('mpegts');
    expect(chooseStrategy(shapes, false).kind).toBe('needs-host');

    const outputDir = join(workspace, 'hls');
    mkdirSync(outputDir, { recursive: true });
    const staged = await stage(store, job, outputDir);

    const outputPath = join(outputDir, 'final.mp4');
    const { received, stderr } = await talkToHost(hostPath, outputDir, [
      { type: 'mux', jobId: job.id, inputs: staged, container: 'mp4', transcode: null, outputPath },
    ]);

    expect(
      received.filter((message) => (message as { type: string }).type === 'error'),
      `host stderr: ${stderr}`,
    ).toEqual([]);
    expect(ffprobeStreams(outputPath)).toContain('video');
  }, 180_000);

  /**
   * The no-host fallback, PLAN §5.8. Fragmented MP4 plus its init segment
   * concatenates into a valid file with no ffmpeg involved — which is what makes
   * the degraded mode worth having.
   */
  it('produces a playable file from fMP4 without the host at all', async () => {
    const store = new MemorySegmentStore();
    const item = await resolveMedia(
      detected(server.url('hls-fmp4/index.m3u8'), 'hls'),
      fetchManifest,
    );
    const variant = await resolveVariant(item, item.variants[0]!, fetchManifest);

    const job = jobOf(planTracks(item, variant));
    await download(job, store);

    const shapes = shapeOf(job);
    expect(shapes[0]?.format).toBe('fmp4');
    // No host: this must still be saveable.
    expect(chooseStrategy(shapes, false)).toMatchObject({ kind: 'concat', extension: 'mp4' });

    const outputDir = join(workspace, 'fallback');
    mkdirSync(outputDir, { recursive: true });
    const parts = await store.parts(job.id, job.tracks[0]!.trackId);
    const outputPath = join(outputDir, 'fallback.mp4');
    writeFileSync(outputPath, Buffer.concat(parts.map((part) => Buffer.from(part as Uint8Array))));

    // The concatenation is a real MP4, not merely named one.
    expect(ffprobeStreams(outputPath)).toContain('video');
  }, 180_000);

  // The guard has to hold against the real binary, not just in a Go unit test.
  it('refuses an output path outside the allowed roots', async () => {
    const allowed = join(workspace, 'allowed');
    mkdirSync(allowed, { recursive: true });
    const input = join(allowed, 'input.ts');
    writeFileSync(input, 'not media, but it exists');

    const { received } = await talkToHost(hostPath, allowed, [
      {
        type: 'mux',
        jobId: 'evil',
        inputs: [{ path: input, kind: 'muxed' }],
        container: 'mp4',
        transcode: null,
        outputPath: join(workspace, 'escaped.mp4'),
      },
    ]);

    const error = received.find((message) => (message as { type: string }).type === 'error') as
      { code: string } | undefined;
    expect(error?.code).toBe('PATH_REJECTED');
    expect(existsSync(join(workspace, 'escaped.mp4'))).toBe(false);
  }, 60_000);

  it('reports ffmpeg availability in its handshake', async () => {
    const { received } = await talkToHost(hostPath, workspace, [
      { type: 'hello', version: '1.0.0' },
    ]);

    const ready = received.find((message) => (message as { type: string }).type === 'ready') as
      { hostVersion: string; ffmpeg: { found: boolean; version?: string } } | undefined;
    expect(ready).toBeDefined();
    expect(ready!.ffmpeg.found).toBe(true);
    expect(ready!.ffmpeg.version).toBeTruthy();
  }, 60_000);
});

const fetchManifest = async (url: string): Promise<string> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
};
