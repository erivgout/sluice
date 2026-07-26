/**
 * M3 end to end: a parsed manifest downloaded over real HTTP into a store.
 *
 * The engine's own tests drive the scheduler with a synthetic fetcher, which is
 * the right way to test retry and backoff. What that cannot catch is the
 * extension's `fetchSegment` getting the Range header wrong, or a segment URL
 * that parses fine and 404s — so this drives the real fetcher against the real
 * corpus and compares the downloaded bytes to the source files.
 *
 * Skipped when the corpus is missing. Run `pnpm corpus` first; CI generates it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORPUS_DIR, startCorpusServer } from '../../scripts/corpus-server.mjs';
import { DownloadScheduler, INIT_SEQUENCE, MemorySegmentStore, createJob } from '@sluice/engine';
import type { Job, TrackPlan } from '@sluice/engine';
import type { Variant } from '@sluice/manifests';
import { fetchSegment, planTracks, readProgress } from './jobs';
import { resolveMedia, resolveVariant } from './resolve';
import type { ManifestFetcher, ResolvedItem } from './resolve';
import type { DetectedMedia } from './types';

const HAS_CORPUS = existsSync(CORPUS_DIR);
type Server = Awaited<ReturnType<typeof startCorpusServer>>;

const CONTEXT = {
  referer: 'https://example.invalid/watch',
  origin: 'https://example.invalid',
  userAgent: null,
  extraHeaders: {},
  cookieStoreId: null,
};

const fetchManifest: ManifestFetcher = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
};

function detected(url: string, kind: DetectedMedia['kind']): DetectedMedia {
  return {
    id: 'test',
    kind,
    source: 'network',
    reason: 'test',
    pageUrl: 'https://example.invalid/watch',
    url,
    title: 'Corpus item',
    contentType: null,
    contentLength: null,
    detectedAt: 0,
    requestContext: CONTEXT,
  };
}

function jobFrom(tracks: TrackPlan[], id: string): Job {
  return createJob({
    id,
    title: 'Corpus item',
    pageUrl: 'https://example.invalid/watch',
    requestContext: CONTEXT,
    createdAt: 0,
    tracks,
  });
}

describe.skipIf(!HAS_CORPUS)('downloading the corpus for real', () => {
  let server: Server;

  beforeAll(async () => {
    server = await startCorpusServer();
  });

  afterAll(async () => {
    await server?.close();
  });

  async function resolveFirstVariant(
    path: string,
    kind: DetectedMedia['kind'],
    pick: (item: ResolvedItem) => Variant,
  ): Promise<{ item: ResolvedItem; variant: Variant }> {
    const item = await resolveMedia(detected(server.url(path), kind), fetchManifest);
    const variant = await resolveVariant(item, pick(item), fetchManifest);
    return { item, variant };
  }

  it('downloads every segment of an HLS stream and writes the real bytes', async () => {
    const store = new MemorySegmentStore();
    const { item, variant } = await resolveFirstVariant(
      'hls-single/index.m3u8',
      'hls',
      (resolved) => resolved.variants[0]!,
    );

    const job = jobFrom(planTracks(item, variant), 'hls-job');
    const result = await new DownloadScheduler(store, fetchSegment).run(job);

    expect(result.state).toBe('completed');
    expect(result.error).toBeNull();

    const trackId = job.tracks[0]!.trackId;
    const segmentCount = Array.isArray(variant.segments) ? variant.segments.length : 0;
    expect(await store.list('hls-job', trackId)).toHaveLength(segmentCount);

    // The bytes on disk must match the file ffmpeg produced, not merely exist.
    const first = readFileSync(join(CORPUS_DIR, 'hls-single', 'seg_000.ts'));
    const stored = store.read('hls-job', trackId, 0);
    expect(stored).toBeDefined();
    expect(Buffer.from(stored!).equals(first)).toBe(true);
  });

  it('downloads an fMP4 stream including its init segment', async () => {
    const store = new MemorySegmentStore();
    const { item, variant } = await resolveFirstVariant(
      'hls-fmp4/index.m3u8',
      'hls',
      (resolved) => resolved.variants[0]!,
    );

    const job = jobFrom(planTracks(item, variant), 'fmp4-job');
    expect(await new DownloadScheduler(store, fetchSegment).run(job)).toMatchObject({
      state: 'completed',
    });

    const trackId = job.tracks[0]!.trackId;
    expect(await store.list('fmp4-job', trackId)).toContain(INIT_SEQUENCE);

    const init = readFileSync(join(CORPUS_DIR, 'hls-fmp4', 'init.mp4'));
    expect(Buffer.from(store.read('fmp4-job', trackId, INIT_SEQUENCE)!).equals(init)).toBe(true);
  });

  /**
   * The Range header is the piece most likely to be silently wrong: HLS
   * byteranges give a length, HTTP ranges are inclusive on both ends, so an
   * off-by-one produces segments that are one byte short and a file that plays
   * until it doesn't.
   */
  it('downloads byte-range segments with the correct inclusive Range header', async () => {
    const store = new MemorySegmentStore();
    const { item, variant } = await resolveFirstVariant(
      'hls-byterange/index.m3u8',
      'hls',
      (resolved) => resolved.variants[0]!,
    );

    const segments = Array.isArray(variant.segments) ? variant.segments : [];
    expect(segments.length).toBeGreaterThan(0);
    expect(segments[0]?.byteRange).not.toBeNull();

    const job = jobFrom(planTracks(item, variant), 'range-job');
    const result = await new DownloadScheduler(store, fetchSegment).run(job);
    expect(result.state).toBe('completed');

    const trackId = job.tracks[0]!.trackId;
    const source = readFileSync(join(CORPUS_DIR, 'hls-byterange', 'stream.ts'));

    for (const segment of segments) {
      const range = segment.byteRange!;
      const stored = store.read('range-job', trackId, segment.sequence);
      expect(stored, `segment ${segment.sequence}`).toBeDefined();
      expect(stored!.byteLength, `segment ${segment.sequence} length`).toBe(range.length);
      // Byte-for-byte against the same slice of the source file.
      const expected = source.subarray(range.offset, range.offset + range.length);
      expect(Buffer.from(stored!).equals(expected), `segment ${segment.sequence} bytes`).toBe(true);
    }

    // Concatenating the segments must reproduce the whole file.
    const total = segments.reduce((sum, segment) => sum + segment.byteRange!.length, 0);
    expect(total).toBe(source.byteLength);
  });

  /**
   * A DASH "video" pick is video-only; its audio is a separate Representation.
   * The plan must carry both, or the muxed output in M5 would be silent.
   */
  it('plans both tracks for a DASH video pick and downloads them', async () => {
    const store = new MemorySegmentStore();
    const item = await resolveMedia(
      detected(server.url('dash/manifest.mpd'), 'dash'),
      fetchManifest,
    );
    const video = item.variants.find((variant) => variant.contentType === 'video')!;

    const tracks = planTracks(item, video);
    expect(tracks).toHaveLength(2);
    expect(tracks.map((track) => track.contentType).toSorted()).toEqual(['audio', 'video']);

    const job = jobFrom(tracks, 'dash-job');
    const result = await new DownloadScheduler(store, fetchSegment).run(job);

    expect(result.state).toBe('completed');
    for (const track of tracks) {
      const stored = await store.list('dash-job', track.trackId);
      expect(stored.length, track.trackId).toBe(track.segments.length + 1); // + init
    }
    expect(await store.size('dash-job')).toBeGreaterThan(0);
  });

  it('reports a fatal failure for a missing segment without retrying it to death', async () => {
    const store = new MemorySegmentStore();
    const broken: TrackPlan = {
      trackId: 'video',
      contentType: 'video',
      initSegment: null,
      segments: [
        {
          url: server.url('hls-single/does-not-exist.ts'),
          byteRange: null,
          durationSec: 4,
          sequence: 0,
        },
      ],
    };

    const result = await new DownloadScheduler(store, fetchSegment, {
      sleep: async () => undefined,
    }).run(jobFrom([broken], 'missing-job'));

    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('SEGMENT_MISSING');
  });

  // M3 acceptance: resume rather than restart.
  it('resumes a partially downloaded stream without refetching', async () => {
    const store = new MemorySegmentStore();
    const { item, variant } = await resolveFirstVariant(
      'hls-single/index.m3u8',
      'hls',
      (resolved) => resolved.variants[0]!,
    );
    const job = jobFrom(planTracks(item, variant), 'resume-job');
    const trackId = job.tracks[0]!.trackId;

    // Pre-stage segment 0, as an interrupted run would have left it.
    const already = readFileSync(join(CORPUS_DIR, 'hls-single', 'seg_000.ts'));
    await store.write('resume-job', trackId, 0, new Uint8Array(already));

    const requested: string[] = [];
    const counting = async (request: Parameters<typeof fetchSegment>[0]) => {
      requested.push(request.url);
      return fetchSegment(request);
    };

    const result = await new DownloadScheduler(store, counting).run(job);
    expect(result.state).toBe('completed');

    const segmentCount = Array.isArray(variant.segments) ? variant.segments.length : 0;
    expect(requested).toHaveLength(segmentCount - 1);
    expect(requested.some((url) => url.endsWith('seg_000.ts'))).toBe(false);
  });

  it('reads progress back off the store for a job that is not running', async () => {
    const store = new MemorySegmentStore();
    const { item, variant } = await resolveFirstVariant(
      'hls-single/index.m3u8',
      'hls',
      (resolved) => resolved.variants[0]!,
    );
    const job = jobFrom(planTracks(item, variant), 'progress-job');

    expect(await readProgress(job, store)).toMatchObject({ completed: 0, bytes: 0 });

    await new DownloadScheduler(store, fetchSegment).run(job);

    const progress = await readProgress(job, store);
    expect(progress.completed).toBe(progress.total);
    expect(progress.bytes).toBeGreaterThan(0);
  });
});

const planVariant = (
  id: string,
  contentType: Variant['contentType'],
  bandwidth: number,
): Variant => ({
  id,
  url: null,
  contentType,
  codec: null,
  width: null,
  height: null,
  bandwidth,
  durationSec: null,
  estimatedBytes: null,
  segments: [{ url: `https://x.invalid/${id}.ts`, byteRange: null, durationSec: 1, sequence: 0 }],
  initSegment: null,
});

describe('planTracks', () => {
  const item = (variants: Variant[]): ResolvedItem => ({
    id: 'i',
    kind: 'dash',
    pageUrl: '',
    manifestUrl: '',
    title: 't',
    variants,
    protection: { protected: false },
    requestContext: CONTEXT,
    warnings: [],
    unsupported: false,
  });

  it('pairs a video pick with the best available audio', () => {
    const video = planVariant('v', 'video', 2_400_000);
    const tracks = planTracks(
      item([video, planVariant('a-low', 'audio', 64_000), planVariant('a-high', 'audio', 192_000)]),
      video,
    );

    expect(tracks).toHaveLength(2);
    expect(tracks[1]?.trackId).toContain('a-high');
  });

  it('leaves a muxed pick as a single track', () => {
    const muxed = planVariant('m', 'muxed', 1_000_000);
    expect(planTracks(item([muxed, planVariant('a', 'audio', 128_000)]), muxed)).toHaveLength(1);
  });

  it('leaves a video pick alone when there is no separate audio', () => {
    const video = planVariant('v', 'video', 1_000_000);
    expect(planTracks(item([video]), video)).toHaveLength(1);
  });

  it('gives each track a distinct id, since it is used as a directory name', () => {
    const video = planVariant('0', 'video', 1_000_000);
    const audio = planVariant('0', 'audio', 128_000);
    const tracks = planTracks(item([video, audio]), video);
    expect(new Set(tracks.map((track) => track.trackId)).size).toBe(tracks.length);
  });
});
