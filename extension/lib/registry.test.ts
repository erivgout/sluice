import { describe, expect, it } from 'vitest';
import { MAX_ITEMS_PER_TAB, MediaRegistry } from './registry';
import type { DetectedMedia } from './types';

function media(url: string, overrides: Partial<DetectedMedia> = {}): DetectedMedia {
  return {
    id: url,
    kind: 'hls',
    source: 'network',
    reason: 'test',
    pageUrl: 'https://example.invalid/watch',
    url,
    title: null,
    contentType: null,
    contentLength: null,
    detectedAt: 0,
    requestContext: {
      referer: null,
      origin: null,
      userAgent: null,
      extraHeaders: {},
      cookieStoreId: null,
    },
    ...overrides,
  };
}

const A = 'https://cdn.example.invalid/a/index.m3u8';
const B = 'https://cdn.example.invalid/b/manifest.mpd';

describe('MediaRegistry', () => {
  it('adds and lists per tab', () => {
    const registry = new MediaRegistry();
    expect(registry.add(1, media(A)).added).toBe(true);
    expect(registry.add(1, media(B, { kind: 'dash' })).added).toBe(true);

    expect(registry.count(1)).toBe(2);
    expect(registry.list(1).map((item) => item.url)).toEqual([A, B]);
  });

  it('keeps tabs isolated', () => {
    const registry = new MediaRegistry();
    registry.add(1, media(A));
    registry.add(2, media(B));

    expect(registry.count(1)).toBe(1);
    expect(registry.count(2)).toBe(1);
    expect(registry.list(1)[0]?.url).toBe(A);
  });

  // M1 acceptance: repeated sightings must not create duplicates.
  it('deduplicates the same URL within a tab', () => {
    const registry = new MediaRegistry();
    expect(registry.add(1, media(A)).added).toBe(true);
    expect(registry.add(1, media(A)).added).toBe(false);
    expect(registry.count(1)).toBe(1);
  });

  it('treats URLs differing only by fragment as the same entry', () => {
    const registry = new MediaRegistry();
    registry.add(1, media(A));
    expect(registry.add(1, media(`${A}#t=30`)).added).toBe(false);
    expect(registry.count(1)).toBe(1);
  });

  it('deduplicates rotating signed URLs and keeps the newest fetchable URL', () => {
    const registry = new MediaRegistry();
    const first = `${A}?token=old&sessionId=one&requestType=manifest`;
    const latest = `${A}?token=fresh&sessionId=two&requestType=manifest`;

    registry.add(1, media(first, { detectedAt: 1 }));
    const result = registry.add(1, media(latest, { detectedAt: 2 }));

    expect(result.added).toBe(false);
    expect(registry.count(1)).toBe(1);
    expect(registry.list(1)[0]).toMatchObject({ url: latest, detectedAt: 2 });
  });

  it('fills in blanks on a repeat sighting without downgrading known fields', () => {
    const registry = new MediaRegistry();
    registry.add(1, media(A, { title: null, contentType: 'application/x-mpegurl' }));

    const { added, item } = registry.add(
      1,
      media(A, { title: 'Episode 1', contentType: null, contentLength: 1234 }),
    );

    expect(added).toBe(false);
    expect(item.title).toBe('Episode 1');
    expect(item.contentType).toBe('application/x-mpegurl');
    expect(item.contentLength).toBe(1234);
  });

  it('enriches technical network entries with page titles and artwork', () => {
    const registry = new MediaRegistry();
    registry.add(1, media(A, { title: 'Generic player', thumbnailUrl: null }));

    expect(
      registry.enrichTab(
        1,
        {
          title: 'My Dress-Up Darling — Episode 3',
          thumbnailUrl: 'https://images.example.invalid/episode.jpg',
        },
        { preferTitle: true },
      ),
    ).toBe(true);

    expect(registry.list(1)[0]).toMatchObject({
      title: 'My Dress-Up Darling — Episode 3',
      thumbnailUrl: 'https://images.example.invalid/episode.jpg',
    });
  });

  // M1 acceptance: "Navigating away clears the tab's registry."
  it('clears one tab without touching the others', () => {
    const registry = new MediaRegistry();
    registry.add(1, media(A));
    registry.add(2, media(B));

    registry.clearTab(1);

    expect(registry.count(1)).toBe(0);
    expect(registry.list(1)).toEqual([]);
    expect(registry.count(2)).toBe(1);
  });

  it('removes child manifests after their master playlist is known', () => {
    const registry = new MediaRegistry();
    registry.add(1, media('https://api.example.invalid/master.m3u8'));
    registry.add(1, media('https://us.example.invalid/video.m3u8'));
    registry.add(1, media('https://eu.example.invalid/audio.m3u8'));
    registry.add(1, media('https://other.example.invalid/unrelated.m3u8'));

    const children = new Set([
      'https://us.example.invalid/video.m3u8',
      'https://eu.example.invalid/audio.m3u8',
    ]);
    const removed = registry.removeWhere(1, (item) => children.has(item.url));

    expect(removed.map((item) => item.url)).toEqual([...children]);
    expect(registry.list(1).map((item) => item.url)).toEqual([
      'https://api.example.invalid/master.m3u8',
      'https://other.example.invalid/unrelated.m3u8',
    ]);
  });

  it('exposes only manifest URLs for the sibling filter', () => {
    const registry = new MediaRegistry();
    registry.add(1, media(A, { kind: 'hls' }));
    registry.add(1, media(B, { kind: 'dash' }));
    registry.add(1, media('https://cdn.example.invalid/c/clip.mp4', { kind: 'progressive' }));

    expect(registry.manifestUrls(1)).toEqual([A, B]);
  });

  it('caps entries per tab, evicting the oldest', () => {
    const registry = new MediaRegistry();
    for (let i = 0; i < MAX_ITEMS_PER_TAB + 5; i++) {
      registry.add(1, media(`https://cdn.example.invalid/${i}.m3u8`));
    }

    expect(registry.count(1)).toBe(MAX_ITEMS_PER_TAB);
    expect(registry.list(1)[0]?.url).toBe('https://cdn.example.invalid/5.m3u8');
  });

  it('drops tabs that no longer exist', () => {
    const registry = new MediaRegistry();
    registry.add(1, media(A));
    registry.add(2, media(B));

    registry.retainTabs([2]);

    expect(registry.tabs()).toEqual([2]);
  });

  // The worker is evicted aggressively; the registry has to survive that.
  it('round-trips through a snapshot', () => {
    const registry = new MediaRegistry();
    registry.add(1, media(A, { title: 'Episode 1' }));
    registry.add(2, media(B, { kind: 'dash' }));

    const restored = MediaRegistry.fromSnapshot(registry.toSnapshot());

    expect(restored.tabs().toSorted()).toEqual([1, 2]);
    expect(restored.list(1)[0]?.title).toBe('Episode 1');
    expect(restored.list(2)[0]?.kind).toBe('dash');
  });

  it('drops stale manifest URLs that were actually HTML responses', () => {
    const restored = MediaRegistry.fromSnapshot({
      '1': [media(A, { contentType: 'text/html; charset=UTF-8' })],
    });

    expect(restored.list(1)).toEqual([]);
  });

  it('survives a missing or malformed snapshot', () => {
    expect(MediaRegistry.fromSnapshot(undefined).tabs()).toEqual([]);
    expect(MediaRegistry.fromSnapshot(null).tabs()).toEqual([]);
    expect(MediaRegistry.fromSnapshot({ 'not-a-tab-id': [media(A)] }).tabs()).toEqual([]);
  });
});
