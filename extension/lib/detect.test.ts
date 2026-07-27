import { describe, expect, it } from 'vitest';
import {
  AUTH_HEADER_PATTERN,
  PROGRESSIVE_MIN_BYTES,
  captureRequestContext,
  classifyResponse,
  detect,
  extensionOf,
  filenameOf,
  formatBytes,
  isSegmentRequest,
  isSiblingOfKnownManifest,
  isYouTubeWatchUrl,
  normalizeContentType,
  normalizeUrl,
  mediaIdentityUrl,
  stableId,
} from './detect';

const CDN = 'https://cdn.example.invalid';

describe('classifyResponse', () => {
  it('classifies HLS by content type', () => {
    for (const contentType of [
      'application/vnd.apple.mpegurl',
      'application/x-mpegURL',
      'audio/mpegurl',
      'application/x-mpegurl; charset=UTF-8',
    ]) {
      expect(
        classifyResponse({ url: `${CDN}/a/playlist`, contentType, contentLength: 900 }),
      ).toEqual({ kind: 'hls', reason: expect.stringContaining('Content-Type') });
    }
  });

  it('classifies DASH by content type', () => {
    expect(
      classifyResponse({
        url: `${CDN}/a/manifest`,
        contentType: 'application/dash+xml',
        contentLength: 2000,
      }),
    ).toMatchObject({ kind: 'dash' });
  });

  // PLAN §5.2: "URL path ends .m3u8 / .mpd regardless of Content-Type (many
  // CDNs send text/plain)".
  it('classifies by URL extension even when the content type lies', () => {
    expect(
      classifyResponse({
        url: `${CDN}/a/index.m3u8`,
        contentType: 'text/plain',
        contentLength: 500,
      }),
    ).toMatchObject({ kind: 'hls' });
    expect(
      classifyResponse({
        url: `${CDN}/a/manifest.mpd`,
        contentType: 'application/octet-stream',
        contentLength: 500,
      }),
    ).toMatchObject({ kind: 'dash' });
  });

  it('rejects manifest-looking URLs that actually returned an HTML page', () => {
    for (const url of [`${CDN}/video.m3u8`, `${CDN}/manifest.mpd`]) {
      expect(
        classifyResponse({
          url,
          contentType: 'text/html; charset=UTF-8',
          contentLength: 0,
        }),
      ).toBeNull();
    }
  });

  it('ignores query strings when reading the extension', () => {
    expect(
      classifyResponse({
        url: `${CDN}/a/index.m3u8?token=abc&expires=123`,
        contentType: null,
        contentLength: null,
      }),
    ).toMatchObject({ kind: 'hls' });
  });

  it('requires a strong media signal and a real size for progressive', () => {
    const big = PROGRESSIVE_MIN_BYTES + 1;
    expect(
      classifyResponse({ url: `${CDN}/clip.mp4`, contentType: 'video/mp4', contentLength: big }),
    ).toMatchObject({ kind: 'progressive' });

    // Too small — almost certainly a segment or a preview.
    expect(
      classifyResponse({ url: `${CDN}/clip.mp4`, contentType: 'video/mp4', contentLength: 1024 }),
    ).toBeNull();

    // Exactly at the threshold is not "greater than" it.
    expect(
      classifyResponse({
        url: `${CDN}/clip.mp4`,
        contentType: 'video/mp4',
        contentLength: PROGRESSIVE_MIN_BYTES,
      }),
    ).toBeNull();

    // No Content-Length at all (chunked) — we cannot judge, so we pass.
    expect(
      classifyResponse({ url: `${CDN}/clip.mp4`, contentType: 'video/mp4', contentLength: null }),
    ).toBeNull();
  });

  it('recognises a large media file when a CDN uses a generic content type', () => {
    const big = PROGRESSIVE_MIN_BYTES + 1;
    for (const contentType of ['application/octet-stream', 'binary/octet-stream', null]) {
      expect(
        classifyResponse({ url: `${CDN}/clip.mp4?token=abc`, contentType, contentLength: big }),
      ).toMatchObject({ kind: 'progressive' });
    }

    // Size alone is not enough for an arbitrary binary endpoint.
    expect(
      classifyResponse({ url: `${CDN}/download?id=1`, contentType: null, contentLength: big }),
    ).toBeNull();
  });

  it('ignores non-media responses', () => {
    for (const contentType of ['text/html', 'application/json', 'image/png', null]) {
      expect(
        classifyResponse({ url: `${CDN}/page`, contentType, contentLength: 10_000_000 }),
      ).toBeNull();
    }
  });

  it('does not crash on unparseable URLs', () => {
    expect(
      classifyResponse({ url: 'not a url', contentType: 'video/mp4', contentLength: 10_000_000 }),
    ).toMatchObject({ kind: 'progressive' });
    expect(extensionOf('not a url')).toBeNull();
  });
});

describe('isYouTubeWatchUrl', () => {
  it('accepts watch and short URLs without matching lookalike domains', () => {
    expect(isYouTubeWatchUrl('https://www.youtube.com/watch?v=abc123')).toBe(true);
    expect(isYouTubeWatchUrl('https://youtu.be/abc123')).toBe(true);
    expect(isYouTubeWatchUrl('https://youtube.example/watch?v=abc123')).toBe(false);
    expect(isYouTubeWatchUrl('https://www.youtube.com/')).toBe(false);
  });
});

describe('isSegmentRequest', () => {
  it('recognises unambiguous segment extensions', () => {
    for (const url of [
      `${CDN}/v/seg_001.ts`,
      `${CDN}/v/chunk-stream0-00001.m4s`,
      `${CDN}/v/x.cmfv`,
      `${CDN}/v/x.cmfa`,
      `${CDN}/v/seg.ts?token=xyz`,
    ]) {
      expect(isSegmentRequest(url), url).toBe(true);
    }
  });

  it('leaves ambiguous extensions alone', () => {
    for (const url of [
      `${CDN}/clip.mp4`,
      `${CDN}/audio.m4a`,
      `${CDN}/index.m3u8`,
      `${CDN}/a.aac`,
    ]) {
      expect(isSegmentRequest(url), url).toBe(false);
    }
  });
});

describe('isSiblingOfKnownManifest', () => {
  const manifests = [`${CDN}/media/hls/index.m3u8`];

  it('matches files in the manifest directory', () => {
    expect(isSiblingOfKnownManifest(`${CDN}/media/hls/init.mp4`, manifests)).toBe(true);
  });

  it('matches files nested below it', () => {
    expect(isSiblingOfKnownManifest(`${CDN}/media/hls/720p/init.mp4`, manifests)).toBe(true);
  });

  it('does not match a sibling directory or another origin', () => {
    expect(isSiblingOfKnownManifest(`${CDN}/media/other/clip.mp4`, manifests)).toBe(false);
    expect(isSiblingOfKnownManifest('https://other.invalid/media/hls/clip.mp4', manifests)).toBe(
      false,
    );
  });

  it('is false when nothing is known yet', () => {
    expect(isSiblingOfKnownManifest(`${CDN}/media/hls/clip.mp4`, [])).toBe(false);
  });
});

describe('detect', () => {
  // M1 acceptance: "Segment requests don't create duplicates."
  it('never registers a .ts segment, however large', () => {
    expect(
      detect({ url: `${CDN}/v/seg_001.ts`, contentType: 'video/mp2t', contentLength: 4_000_000 }),
    ).toBeNull();
  });

  it('never registers an .m4s segment', () => {
    expect(
      detect({ url: `${CDN}/v/chunk-0.m4s`, contentType: 'video/mp4', contentLength: 4_000_000 }),
    ).toBeNull();
  });

  it('suppresses fMP4 segments that sit beside a known manifest', () => {
    const known = [`${CDN}/media/dash/manifest.mpd`];
    const facts = {
      url: `${CDN}/media/dash/init-stream0.mp4`,
      contentType: 'video/mp4',
      contentLength: 4_000_000,
    };
    expect(detect(facts, known)).toBeNull();
    // …but the very same file is a legitimate find when no manifest is known.
    expect(detect(facts, [])).toMatchObject({ kind: 'progressive' });
  });

  it('still registers a manifest that sits beside another manifest', () => {
    // Master and media playlists share a directory; the sibling filter must not
    // swallow the media playlist.
    const known = [`${CDN}/media/hls/master.m3u8`];
    expect(
      detect(
        { url: `${CDN}/media/hls/stream_0.m3u8`, contentType: null, contentLength: null },
        known,
      ),
    ).toMatchObject({ kind: 'hls' });
  });
});

describe('captureRequestContext', () => {
  it('captures referer, origin, user-agent, auth, and player fingerprint headers', () => {
    const context = captureRequestContext([
      { name: 'Referer', value: 'https://example.invalid/watch' },
      { name: 'Origin', value: 'https://example.invalid' },
      { name: 'User-Agent', value: 'Mozilla/5.0' },
      { name: 'Authorization', value: 'Bearer abc' },
      { name: 'X-Api-Key', value: 'k1' },
      { name: 'X-Playback-Token', value: 't1' },
      { name: 'X-Custom-Auth-Id', value: 'a1' },
      { name: 'Accept', value: 'application/vnd.apple.mpegurl' },
      { name: 'Accept-Language', value: 'en-US,en;q=0.9' },
      { name: 'Sec-Fetch-Site', value: 'cross-site' },
      { name: 'Sec-CH-UA-Platform', value: '"Windows"' },
      { name: 'Accept-Encoding', value: 'gzip' },
      { name: 'Cookie', value: 'session=zzz' },
    ]);

    expect(context.referer).toBe('https://example.invalid/watch');
    expect(context.origin).toBe('https://example.invalid');
    expect(context.userAgent).toBe('Mozilla/5.0');
    expect(context.extraHeaders).toEqual({
      Authorization: 'Bearer abc',
      'X-Api-Key': 'k1',
      'X-Playback-Token': 't1',
      'X-Custom-Auth-Id': 'a1',
      Accept: 'application/vnd.apple.mpegurl',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-CH-UA-Platform': '"Windows"',
    });
  });

  // The browser attaches cookies itself; copying them into extension storage
  // would be redundant and a needless place for credentials to sit.
  it('does not capture cookies', () => {
    const context = captureRequestContext([{ name: 'Cookie', value: 'session=zzz' }]);
    expect(Object.keys(context.extraHeaders)).toHaveLength(0);
  });

  it('skips headers with no value', () => {
    const context = captureRequestContext([{ name: 'Authorization' }]);
    expect(context.extraHeaders).toEqual({});
  });

  it('defaults cookieStoreId to null and honours an override', () => {
    expect(captureRequestContext([]).cookieStoreId).toBeNull();
    expect(captureRequestContext([], { cookieStoreId: 'firefox-container-3' }).cookieStoreId).toBe(
      'firefox-container-3',
    );
  });

  it('allows auth and player fingerprint headers but not transport-managed headers', () => {
    expect(AUTH_HEADER_PATTERN.test('authorization')).toBe(true);
    expect(AUTH_HEADER_PATTERN.test('x-api-key')).toBe(true);
    expect(AUTH_HEADER_PATTERN.test('accept')).toBe(true);
    expect(AUTH_HEADER_PATTERN.test('sec-fetch-site')).toBe(true);
    expect(AUTH_HEADER_PATTERN.test('accept-encoding')).toBe(false);
    expect(AUTH_HEADER_PATTERN.test('cookie')).toBe(false);
  });
});

describe('helpers', () => {
  it('normalizes content types', () => {
    expect(normalizeContentType('Application/X-MPEGURL; charset=utf-8')).toBe(
      'application/x-mpegurl',
    );
    expect(normalizeContentType('')).toBeNull();
    expect(normalizeContentType(null)).toBeNull();
  });

  it('drops the fragment when normalizing URLs', () => {
    expect(normalizeUrl(`${CDN}/a.m3u8#t=10`)).toBe(`${CDN}/a.m3u8`);
    expect(normalizeUrl(`${CDN}/a.m3u8?x=1`)).toBe(`${CDN}/a.m3u8?x=1`);
    expect(normalizeUrl('nonsense')).toBe('nonsense');
  });

  it('ignores rotating media authorization values when identifying a resource', () => {
    expect(
      mediaIdentityUrl(`${CDN}/a.m3u8?quality=480&token=one&sessionId=s1&requestType=manifest`),
    ).toBe(`${CDN}/a.m3u8?quality=480`);
    expect(mediaIdentityUrl(`${CDN}/a.m3u8?quality=720`)).not.toBe(
      mediaIdentityUrl(`${CDN}/a.m3u8?quality=480`),
    );
  });

  it('produces stable, order-sensitive ids', () => {
    expect(stableId(7, 'https://a.invalid/x')).toBe(stableId(7, 'https://a.invalid/x'));
    expect(stableId(7, 'https://a.invalid/x')).not.toBe(stableId(8, 'https://a.invalid/x'));
    expect(stableId('ab', 'c')).not.toBe(stableId('a', 'bc'));
  });

  it('extracts a display filename', () => {
    expect(filenameOf(`${CDN}/media/hls/index.m3u8`)).toBe('index.m3u8');
    expect(filenameOf(`${CDN}/`)).toBe('cdn.example.invalid');
  });

  it('formats byte counts', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(20 * 1024 * 1024)).toBe('20 MB');
  });
});
