/**
 * M2 end to end: detected item -> real HTTP fetch -> parsed variants.
 *
 * The parser has its own fixture tests; what this covers is the *wiring* —
 * that a `DetectedMedia` produced by M1's detection actually resolves into the
 * variant list the popup renders, against manifests a real server produced.
 *
 * Skipped when the corpus is missing. Run `pnpm corpus` first; CI generates it.
 */
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORPUS_DIR, startCorpusServer } from '../../scripts/corpus-server.mjs';
import {
  ResolveError,
  describeVariant,
  displayVariants,
  resolveDownloadVariants,
  resolveMedia,
  sortVariants,
} from './resolve';
import type { ManifestFetcher } from './resolve';
import type { DetectedMedia } from './types';
import type { Variant } from '@sluice/manifests';

const HAS_CORPUS = existsSync(CORPUS_DIR);

type Server = Awaited<ReturnType<typeof startCorpusServer>>;

/** A fetcher that replays nothing special — the corpus server gates on nothing. */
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
    title: null,
    contentType: null,
    contentLength: null,
    detectedAt: 0,
    requestContext: {
      referer: 'https://example.invalid/watch',
      origin: 'https://example.invalid',
      userAgent: null,
      extraHeaders: {},
      cookieStoreId: null,
    },
  };
}

describe.skipIf(!HAS_CORPUS)('resolveMedia against the corpus', () => {
  let server: Server;

  beforeAll(async () => {
    server = await startCorpusServer();
  });

  afterAll(async () => {
    await server?.close();
  });

  it('resolves an HLS master playlist into its variants', async () => {
    const item = await resolveMedia(
      detected(server.url('hls-multi/master.m3u8'), 'hls'),
      fetchManifest,
    );

    expect(item.protection.protected).toBe(false);
    expect(item.unsupported).toBe(false);
    expect(item.variants).toHaveLength(3);

    // ffmpeg's master lists 360/720/1080; sorting puts the best first.
    const sorted = sortVariants(item.variants);
    expect(sorted.map((variant) => variant.height)).toEqual([1080, 720, 360]);
    expect(sorted.map(describeVariant)).toEqual(['1080p', '720p', '360p']);
    // Variants are lazy until the user picks one.
    expect(sorted[0]?.segments).toBe('lazy');
    expect(sorted[0]?.bandwidth).toBeGreaterThan(0);
    expect(sorted[0]?.codec).toContain('avc1');
  });

  it('resolves an HLS media playlist into concrete segments', async () => {
    const item = await resolveMedia(
      detected(server.url('hls-single/index.m3u8'), 'hls'),
      fetchManifest,
    );

    expect(item.variants).toHaveLength(1);
    const variant = item.variants[0];
    expect(Array.isArray(variant?.segments)).toBe(true);
    expect(Array.isArray(variant?.segments) && variant.segments.length).toBeGreaterThan(0);
    expect(variant?.durationSec).toBeGreaterThan(0);

    // Every segment URL must be absolute and fetchable.
    const segments = Array.isArray(variant?.segments) ? variant.segments : [];
    for (const segment of segments) expect(segment.url.startsWith('http')).toBe(true);
    const head = await fetch(segments[0]!.url, { method: 'HEAD' });
    expect(head.status).toBe(200);
  });

  it('captures the EXT-X-MAP init segment for fMP4 playlists', async () => {
    const item = await resolveMedia(
      detected(server.url('hls-fmp4/index.m3u8'), 'hls'),
      fetchManifest,
    );

    const init = item.variants[0]?.initSegment;
    expect(init?.url).toBe(server.url('hls-fmp4/init.mp4'));
    // Without this file the download is unplayable, so it must really exist.
    expect((await fetch(init!.url, { method: 'HEAD' })).status).toBe(200);
  });

  it('resolves a DASH manifest into separate audio and video tracks', async () => {
    const item = await resolveMedia(
      detected(server.url('dash/manifest.mpd'), 'dash'),
      fetchManifest,
    );

    expect(item.protection.protected).toBe(false);
    const types = item.variants.map((variant) => variant.contentType).toSorted();
    expect(types).toEqual(['audio', 'video']);

    // This is the fact that forces the mux step in M4/M5.
    expect(item.variants.length).toBeGreaterThanOrEqual(2);

    for (const variant of item.variants) {
      const segments = Array.isArray(variant.segments) ? variant.segments : [];
      expect(segments.length, `${variant.id} segments`).toBeGreaterThan(0);
      // Sequential on purpose: this is a handful of HEADs against a local
      // server, and one failing URL is far easier to read in isolation.
      // Segment URLs come out of $RepresentationID$/$Number$ substitution, so a
      // template bug shows up here as a 404 rather than as a parse failure.
      expect((await fetch(segments[0]!.url, { method: 'HEAD' })).status, segments[0]!.url).toBe(
        200,
      );
      expect((await fetch(variant.initSegment!.url, { method: 'HEAD' })).status).toBe(200);
    }
  });

  it('lists every bitrate of a multi-representation DASH manifest', async () => {
    const item = await resolveMedia(
      detected(server.url('dash-multi/manifest.mpd'), 'dash'),
      fetchManifest,
    );

    const video = sortVariants(item.variants).filter((v) => v.contentType === 'video');
    expect(video.length).toBeGreaterThanOrEqual(2);
    expect(video.map((v) => v.height)).toEqual([720, 360]);
  });

  it('turns a progressive file into a single ready variant without fetching', async () => {
    const item = await resolveMedia(
      {
        ...detected(server.url('progressive/clip.mp4'), 'progressive'),
        contentType: 'video/mp4',
        contentLength: 711_505,
      },
      () => {
        throw new Error('progressive media must not fetch a manifest');
      },
    );

    expect(item.variants).toHaveLength(1);
    expect(item.variants[0]?.estimatedBytes).toBe(711_505);
    expect(Array.isArray(item.variants[0]?.segments) && item.variants[0].segments).toHaveLength(1);
    expect(item.directDownload).toEqual({
      url: server.url('progressive/clip.mp4'),
      contentType: 'video/mp4',
      expectedBytes: 711_505,
    });
  });

  it('reports a fetch failure as an actionable error', async () => {
    await expect(
      resolveMedia(detected(server.url('does-not-exist.m3u8'), 'hls'), fetchManifest),
    ).rejects.toThrow(ResolveError);
  });

  it('reports a parse failure rather than producing an empty item', async () => {
    // A real MP4 is not a playlist; parsing must fail loudly.
    await expect(
      resolveMedia(detected(server.url('progressive/clip.mp4'), 'hls'), fetchManifest),
    ).rejects.toThrow(ResolveError);
  });
});

describe('YouTube resolution', () => {
  it('creates a companion-backed best-video-and-audio choice without fetching a manifest', async () => {
    const item = await resolveMedia(
      {
        ...detected('https://www.youtube.com/watch?v=owned-video', 'youtube'),
        title: 'My uploaded video',
      },
      () => {
        throw new Error('YouTube should be delegated to the companion');
      },
    );

    expect(item.externalDownload).toEqual({
      provider: 'youtube',
      url: 'https://www.youtube.com/watch?v=owned-video',
    });
    expect(item.variants).toHaveLength(1);
    expect(item.variants[0]?.id).toBe('best');
  });
});

describe('HLS alternate audio', () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Deutsch",LANGUAGE="de",DEFAULT=NO,AUTOSELECT=YES,URI="audio/de.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480,AUDIO="aud"
video/480.m3u8
`;
  const media = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXTINF:4,
segment.m4s
#EXT-X-ENDLIST
`;

  it('exposes default audio first and resolves it with a selected video rendition', async () => {
    const item = await resolveMedia(
      detected('https://cdn.invalid/master.m3u8', 'hls'),
      async () => master,
    );
    expect(item.variants.map((variant) => variant.contentType)).toEqual([
      'video',
      'audio',
      'audio',
    ]);
    expect(item.variants[1]?.url).toBe('https://cdn.invalid/audio/en.m3u8');
    expect(displayVariants(item.variants).map((variant) => variant.contentType)).toEqual(['video']);

    const required = await resolveDownloadVariants(item, item.variants[0]!, async () => media);
    expect(required.map((variant) => variant.contentType)).toEqual(['video', 'audio']);
    expect(required.every((variant) => Array.isArray(variant.segments))).toBe(true);
    expect(required[1]?.url).toBe('https://cdn.invalid/audio/en.m3u8');
  });

  it('uses the audio rendition linked to the selected variant group', async () => {
    const groupedMaster = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="main",NAME="Main",DEFAULT=YES,URI="audio/main.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="commentary",NAME="Commentary",DEFAULT=YES,URI="audio/commentary.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480,AUDIO="main"
video/main.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=854x480,AUDIO="commentary"
video/commentary.m3u8
`;
    const item = await resolveMedia(
      detected('https://cdn.invalid/master.m3u8', 'hls'),
      async () => groupedMaster,
    );

    const required = await resolveDownloadVariants(item, item.variants[1]!, async () => media);
    expect(required[1]?.url).toBe('https://cdn.invalid/audio/commentary.m3u8');
  });

  it('reports the failing track and underlying HTTP status', async () => {
    const item = await resolveMedia(
      detected('https://cdn.invalid/master.m3u8', 'hls'),
      async () => master,
    );

    await expect(
      resolveDownloadVariants(item, item.variants[0]!, async (url) => {
        if (url.includes('/video/')) return media;
        throw new Error('HTTP 403 from cdn.invalid');
      }),
    ).rejects.toThrow('Could not fetch the companion audio playlist: HTTP 403 from cdn.invalid');
  });
});

/** Builds a bare Variant; only the fields sortVariants reads matter here. */
function makeVariant(
  id: string,
  contentType: 'video' | 'audio' | 'muxed',
  height: number | null,
): Variant {
  return {
    id,
    url: null,
    contentType,
    codec: null,
    width: null,
    height,
    bandwidth: null,
    durationSec: null,
    estimatedBytes: null,
    segments: 'lazy',
    initSegment: null,
  };
}

describe('variant presentation', () => {
  it('orders video before muxed before audio, best first', () => {
    const sorted = sortVariants([
      makeVariant('a', 'audio', null),
      makeVariant('v360', 'video', 360),
      makeVariant('m', 'muxed', 480),
      makeVariant('v1080', 'video', 1080),
    ]);

    expect(sorted.map((v) => v.id)).toEqual(['v1080', 'v360', 'm', 'a']);
  });

  it('still displays an audio-only rendition', () => {
    expect(displayVariants([makeVariant('a', 'audio', null)])).toHaveLength(1);
  });
});
