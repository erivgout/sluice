/**
 * M1 acceptance, proven against real HTTP.
 *
 * These drive the detection pipeline with responses from a local server serving
 * the generated corpus, replaying the request sequence a real player makes:
 * fetch the master playlist, fetch a media playlist, then pull segments. That is
 * the only way to be honest about "segment requests don't create duplicates" —
 * a unit test can only assert against headers the test author invented.
 *
 * Skipped when the corpus is missing. Run `pnpm corpus` first; CI generates it.
 */
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORPUS_DIR, startCorpusServer } from '../../scripts/corpus-server.mjs';
import { MediaRegistry } from './registry';
import { contentLengthOf, contentRangeTotalOf, ingest } from './pipeline';
import type { ObservedResponse } from './pipeline';

const HAS_CORPUS = existsSync(CORPUS_DIR);
const TAB = 1;

type Server = Awaited<ReturnType<typeof startCorpusServer>>;

describe.skipIf(!HAS_CORPUS)('detection pipeline over real HTTP', () => {
  let server: Server;

  beforeAll(async () => {
    server = await startCorpusServer();
  });

  afterAll(async () => {
    await server?.close();
  });

  /** Performs a real request and shapes it like a webRequest observation. */
  async function observe(path: string, pageUrl: string): Promise<ObservedResponse> {
    const url = server.url(path);
    const requestHeaders = [
      { name: 'Referer', value: pageUrl },
      { name: 'Origin', value: new URL(pageUrl).origin },
      { name: 'User-Agent', value: 'sluice-test' },
      { name: 'Authorization', value: 'Bearer test-token' },
    ];
    const response = await fetch(url, { headers: { Referer: pageUrl } });
    await response.arrayBuffer();

    const responseHeaders = [...response.headers].map(([name, value]) => ({ name, value }));
    return { url, requestHeaders, responseHeaders };
  }

  async function feed(
    registry: MediaRegistry,
    paths: string[],
    pageUrl = 'https://example.invalid/watch',
  ) {
    const added: string[] = [];
    for (const path of paths) {
      // Sequential on purpose: the point is to replay a player's request order,
      // because the sibling-of-known-manifest filter depends on the manifest
      // having been registered before its segments are seen.
      const observed = await observe(path, pageUrl);
      const item = ingest(observed, registry, { tabId: TAB, now: 0 });
      if (item) added.push(item.url);
    }
    return added;
  }

  it('registers an HLS master playlist and its media playlists, but no segments', async () => {
    const registry = new MediaRegistry();

    // Exactly what a player does: master, then a media playlist, then segments.
    await feed(registry, [
      'hls-multi/master.m3u8',
      'hls-multi/stream_0.m3u8',
      'hls-multi/stream_0_000.ts',
      'hls-multi/stream_0_001.ts',
    ]);

    const urls = registry.list(TAB).map((item) => item.url);
    expect(urls.some((url) => url.endsWith('master.m3u8'))).toBe(true);
    expect(urls.some((url) => url.endsWith('stream_0.m3u8'))).toBe(true);
    expect(urls.some((url) => url.endsWith('.ts'))).toBe(false);
    expect(registry.list(TAB).every((item) => item.kind === 'hls')).toBe(true);
  });

  it('registers a DASH manifest and suppresses its fMP4 segments', async () => {
    const registry = new MediaRegistry();

    await feed(registry, [
      'dash/manifest.mpd',
      'dash/init-stream0.m4s',
      'dash/chunk-stream0-00001.m4s',
      'dash/init-stream1.m4s',
    ]);

    const items = registry.list(TAB);
    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe('dash');
    expect(items[0]?.url).toContain('manifest.mpd');
  });

  it('registers a progressive file from its content type and size', async () => {
    const registry = new MediaRegistry();
    await feed(registry, ['progressive/clip.mp4']);

    const items = registry.list(TAB);
    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe('progressive');
    expect(items[0]?.contentType).toBe('video/mp4');
    expect(items[0]?.contentLength).toBeGreaterThan(512 * 1024);
  });

  it('uses Content-Range total size instead of a small partial response length', () => {
    const responseHeaders = [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '65536' },
      { name: 'Content-Range', value: 'bytes 0-65535/2087714816' },
    ];
    expect(contentRangeTotalOf(responseHeaders)).toBe(2_087_714_816);
    expect(contentLengthOf(responseHeaders)).toBe(2_087_714_816);

    const registry = new MediaRegistry();
    ingest(
      {
        url: 'https://cdn.example.invalid/watch.mp4?token=abc',
        requestHeaders: [{ name: 'Referer', value: 'https://example.invalid/watch' }],
        responseHeaders,
      },
      registry,
      { tabId: TAB, now: 0 },
    );

    expect(registry.list(TAB)[0]).toMatchObject({
      kind: 'progressive',
      contentLength: 2_087_714_816,
    });
  });

  // M1 acceptance: "Segment requests don't create duplicates."
  it('does not grow the registry as a stream plays out', async () => {
    const registry = new MediaRegistry();

    await feed(registry, ['hls-single/index.m3u8']);
    const afterManifest = registry.count(TAB);

    // Replay the playlist and every segment several times over, the way a
    // long-running player re-fetches things.
    for (let round = 0; round < 3; round++) {
      await feed(registry, ['hls-single/index.m3u8', 'hls-single/seg_000.ts']);
    }

    expect(afterManifest).toBe(1);
    expect(registry.count(TAB)).toBe(1);
  });

  it('captures the request context needed to replay segment fetches', async () => {
    const registry = new MediaRegistry();
    await feed(registry, ['hls-single/index.m3u8'], 'https://example.invalid/watch?v=1');

    const context = registry.list(TAB)[0]?.requestContext;
    expect(context?.referer).toBe('https://example.invalid/watch?v=1');
    expect(context?.origin).toBe('https://example.invalid');
    expect(context?.userAgent).toBe('sluice-test');
    expect(context?.extraHeaders).toEqual({ Authorization: 'Bearer test-token' });
  });

  it('uses the Referer as the page URL', async () => {
    const registry = new MediaRegistry();
    await feed(registry, ['hls-single/index.m3u8'], 'https://example.invalid/watch?v=2');
    expect(registry.list(TAB)[0]?.pageUrl).toBe('https://example.invalid/watch?v=2');
  });

  // M1 acceptance: "Navigating away clears the tab's registry."
  it('clears one tab on navigation without disturbing another', async () => {
    const registry = new MediaRegistry();
    await feed(registry, ['hls-single/index.m3u8']);

    const other = await observe('dash/manifest.mpd', 'https://example.invalid/other');
    ingest(other, registry, { tabId: 2, now: 0 });

    expect(registry.count(TAB)).toBe(1);
    expect(registry.count(2)).toBe(1);

    registry.clearTab(TAB); // what the main_frame listener does

    expect(registry.count(TAB)).toBe(0);
    expect(registry.count(2)).toBe(1);
  });

  it('serves byte ranges, which the engine needs for EXT-X-BYTERANGE', async () => {
    const response = await fetch(server.url('hls-byterange/stream.ts'), {
      headers: { Range: 'bytes=0-99' },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-length')).toBe('100');
    expect((await response.arrayBuffer()).byteLength).toBe(100);
  });

  it('refuses path traversal', async () => {
    const response = await fetch(`${server.baseUrl}/../package.json`);
    expect([403, 404]).toContain(response.status);
  });
});

describe('request-context fidelity', () => {
  it('does not invent an Origin header when the player sent none', () => {
    const registry = new MediaRegistry();
    ingest(
      {
        url: 'https://cdn.example.invalid/master.m3u8',
        requestHeaders: [{ name: 'Referer', value: 'https://watch.example.invalid/episode' }],
        responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
      },
      registry,
      {
        tabId: TAB,
        now: 0,
        pageUrlFallback: 'https://watch.example.invalid/episode',
      },
    );

    expect(registry.list(TAB)[0]?.requestContext).toMatchObject({
      referer: 'https://watch.example.invalid/episode',
      origin: null,
    });
  });
});
