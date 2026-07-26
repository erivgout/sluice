import { describe, expect, it } from 'vitest';
import { DashParseError, parseMpd } from '../src/dash';
import type { DashManifest } from '../src/dash';
import { fixture, fixtureUrl } from './helpers';

function mpd(name: string): DashManifest {
  return parseMpd(fixture(`dash/${name}`), fixtureUrl(name));
}

const BASE = 'https://cdn.example.invalid/media/vod';

describe('SegmentTemplate with SegmentTimeline', () => {
  it('reads separate audio and video representations', () => {
    const manifest = mpd('template-timeline-basic.mpd');

    expect(manifest.live).toBe(false);
    expect(manifest.durationSec).toBe(12);
    expect(manifest.variants).toHaveLength(2);

    const [video, audio] = manifest.variants;
    expect(video).toMatchObject({
      id: 'video-720',
      contentType: 'video',
      codec: 'avc1.4d401f',
      width: 1280,
      height: 720,
      bandwidth: 2400000,
    });
    expect(audio).toMatchObject({ id: 'audio-128', contentType: 'audio', codec: 'mp4a.40.2' });

    // This is the fact that forces a mux step: two tracks, no single file.
    expect(new Set(manifest.variants.map((v) => v.contentType))).toEqual(
      new Set(['video', 'audio']),
    );
  });

  it('substitutes $RepresentationID$ and a padded $Number$', () => {
    const manifest = mpd('template-timeline-basic.mpd');
    const video = manifest.variants[0];

    expect(video?.initSegment?.url).toBe(`${BASE}/init-video-720.m4s`);
    const segments = video?.segments;
    expect(Array.isArray(segments)).toBe(true);
    expect(Array.isArray(segments) && segments.map((s) => s.url)).toEqual([
      `${BASE}/chunk-video-720-00001.m4s`,
      `${BASE}/chunk-video-720-00002.m4s`,
      `${BASE}/chunk-video-720-00003.m4s`,
    ]);
  });

  it('converts segment durations out of the timescale', () => {
    const manifest = mpd('template-timeline-basic.mpd');
    const video = manifest.variants[0];
    // 61440 / 15360 = 4s
    expect(Array.isArray(video?.segments) && video.segments[0]?.durationSec).toBe(4);

    const audio = manifest.variants[1];
    // 192000 / 48000 = 4s
    expect(Array.isArray(audio?.segments) && audio.segments[0]?.durationSec).toBe(4);
  });

  // r="4" means the entry PLUS four more. Reading it as a total silently
  // truncates the download by one segment.
  it('expands S@r as "this entry plus r more"', () => {
    const manifest = mpd('template-timeline-repeat.mpd');
    const segments = manifest.variants[0]?.segments;
    expect(Array.isArray(segments) && segments).toHaveLength(5);
    expect(Array.isArray(segments) && segments.map((s) => s.url)).toEqual([
      `${BASE}/seg-1.m4s`,
      `${BASE}/seg-2.m4s`,
      `${BASE}/seg-3.m4s`,
      `${BASE}/seg-4.m4s`,
      `${BASE}/seg-5.m4s`,
    ]);
  });

  it('terminates S@r="-1" using the period duration', () => {
    const manifest = mpd('template-timeline-negative-repeat.mpd');
    const segments = manifest.variants[0]?.segments;
    // 24s / 4s
    expect(Array.isArray(segments) && segments).toHaveLength(6);
  });

  it('restarts the timeline cursor at an explicit t, leaving the gap', () => {
    const manifest = mpd('template-timeline-gaps.mpd');
    const segments = manifest.variants[0]?.segments;
    expect(Array.isArray(segments) && segments.map((s) => s.url)).toEqual([
      `${BASE}/seg-0.m4s`,
      `${BASE}/seg-4000.m4s`,
      `${BASE}/seg-20000.m4s`,
    ]);
  });

  it('substitutes $Time$ in timescale units', () => {
    const manifest = mpd('template-time-based.mpd');
    const segments = manifest.variants[0]?.segments;
    expect(Array.isArray(segments) && segments.map((s) => s.url)).toEqual([
      `${BASE}/v0/t-0.m4s`,
      `${BASE}/v0/t-360000.m4s`,
      `${BASE}/v0/t-720000.m4s`,
    ]);
    expect(manifest.variants[0]?.initSegment?.url).toBe(`${BASE}/v0/init.mp4`);
  });

  it('substitutes $Bandwidth$ and preserves an escaped $$', () => {
    const manifest = mpd('template-bandwidth-padding.mpd');
    const segments = manifest.variants[0]?.segments;
    expect(manifest.variants[0]?.initSegment?.url).toBe(`${BASE}/1200000/init.mp4`);
    expect(Array.isArray(segments) && segments[0]?.url).toBe(`${BASE}/1200000/cost$-00001.m4s`);
    expect(Array.isArray(segments) && segments).toHaveLength(3);
  });

  it('inherits a SegmentTemplate declared on the AdaptationSet', () => {
    const manifest = mpd('template-on-adaptationset.mpd');
    expect(manifest.variants).toHaveLength(2);

    const [low, high] = manifest.variants;
    expect(low?.initSegment?.url).toBe(`${BASE}/360p/init.mp4`);
    expect(high?.initSegment?.url).toBe(`${BASE}/720p/init.mp4`);
    // Inherited mimeType and codecs come from the AdaptationSet.
    expect(low?.codec).toBe('avc1.4d401f');
    expect(low?.contentType).toBe('video');
    expect(Array.isArray(low?.segments) && low.segments[0]?.url).toBe(`${BASE}/360p/seg-1.m4s`);
  });
});

describe('SegmentTemplate without a timeline', () => {
  it('derives the segment count from the period duration', () => {
    const manifest = mpd('template-fixed-duration.mpd');
    const segments = manifest.variants[0]?.segments;
    // ceil(21 / 4) = 6
    expect(Array.isArray(segments) && segments).toHaveLength(6);
    expect(Array.isArray(segments) && segments[5]?.url).toBe(`${BASE}/seg-6.m4s`);
  });
});

describe('SegmentList', () => {
  it('reads explicit segment URLs and an Initialization sourceURL', () => {
    const manifest = mpd('segment-list.mpd');
    const variant = manifest.variants[0];

    expect(variant?.initSegment?.url).toBe(`${BASE}/v0/init.mp4`);
    expect(Array.isArray(variant?.segments) && variant.segments.map((s) => s.url)).toEqual([
      `${BASE}/v0/seg-1.m4s`,
      `${BASE}/v0/seg-2.m4s`,
      `${BASE}/v0/seg-3.m4s`,
    ]);
    expect(Array.isArray(variant?.segments) && variant.segments[0]?.durationSec).toBe(4);
  });

  // DASH ranges are inclusive; HLS byteranges give a length. "0-1199" is 1200
  // bytes, not 1199 — the classic off-by-one when converting between them.
  it('converts inclusive byte ranges to offset/length', () => {
    const manifest = mpd('segment-list-ranges.mpd');
    const variant = manifest.variants[0];

    expect(variant?.initSegment?.byteRange).toEqual({ offset: 0, length: 1200 });
    expect(Array.isArray(variant?.segments) && variant.segments[0]?.byteRange).toEqual({
      offset: 1200,
      length: 100000,
    });
    // The BaseURL names the single file every range addresses.
    expect(Array.isArray(variant?.segments) && variant.segments[0]?.url).toBe(
      `${BASE}/v0/stream.mp4`,
    );
  });
});

describe('SegmentBase', () => {
  it('treats each representation as one file with an init range', () => {
    const manifest = mpd('segment-base.mpd');
    expect(manifest.variants).toHaveLength(2);

    const video = manifest.variants[0];
    expect(video?.initSegment?.byteRange).toEqual({ offset: 0, length: 1201 });
    expect(Array.isArray(video?.segments) && video.segments).toHaveLength(1);
    expect(Array.isArray(video?.segments) && video.segments[0]?.url).toBe(`${BASE}/video-720.mp4`);

    const audio = manifest.variants[1];
    expect(audio?.contentType).toBe('audio');
    expect(Array.isArray(audio?.segments) && audio.segments[0]?.url).toBe(`${BASE}/audio-128.mp4`);
  });
});

describe('BaseURL inheritance', () => {
  it('accumulates a BaseURL declared at every level', () => {
    const manifest = mpd('baseurl-inheritance.mpd');
    const variant = manifest.variants[0];
    const expected = `${BASE}/cdn/period0/video/720p`;

    expect(variant?.initSegment?.url).toBe(`${expected}/init.mp4`);
    expect(Array.isArray(variant?.segments) && variant.segments[0]?.url).toBe(
      `${expected}/seg-1.m4s`,
    );
  });

  it('lets an absolute BaseURL override everything above it', () => {
    const manifest = mpd('baseurl-absolute.mpd');
    const variant = manifest.variants[0];
    expect(variant?.initSegment?.url).toBe('https://edge.example.invalid/pool/init.mp4');
    expect(Array.isArray(variant?.segments) && variant.segments[0]?.url).toBe(
      'https://edge.example.invalid/pool/seg-1.m4s',
    );
  });
});

describe('multiple representations', () => {
  it('lists every bitrate plus the separate audio track', () => {
    const manifest = mpd('multi-representation.mpd');
    expect(manifest.variants).toHaveLength(4);

    const video = manifest.variants.filter((v) => v.contentType === 'video');
    expect(video.map((v) => v.height)).toEqual([360, 720, 1080]);
    expect(video.map((v) => v.bandwidth)).toEqual([800000, 2400000, 5000000]);
    expect(video.map((v) => v.codec)).toEqual(['avc1.4d401e', 'avc1.4d401f', 'avc1.640028']);

    expect(manifest.variants.filter((v) => v.contentType === 'audio')).toHaveLength(1);
  });

  it('estimates bytes from bandwidth and duration', () => {
    const manifest = mpd('multi-representation.mpd');
    const variant = manifest.variants[0];
    expect(variant?.estimatedBytes).toBe(Math.round((800000 / 8) * 12));
  });
});

// PLAN §5.4: v1 may take Period 0, but must warn rather than silently truncate.
describe('multi-period', () => {
  it('reads only the first period and says so', () => {
    const manifest = mpd('multi-period.mpd');

    expect(manifest.periodCount).toBe(3);
    expect(manifest.warnings.join(' ')).toContain('3 periods');
    expect(manifest.warnings.join(' ')).toContain('only the first');

    const segments = manifest.variants[0]?.segments;
    expect(Array.isArray(segments) && segments[0]?.url).toBe(`${BASE}/p1/seg-1.m4s`);
  });

  it('does not warn about periods on a single-period manifest', () => {
    expect(mpd('template-timeline-basic.mpd').warnings.join(' ')).not.toContain('periods');
  });
});

describe('live', () => {
  it('flags type="dynamic" and warns', () => {
    const manifest = mpd('live-dynamic.mpd');
    expect(manifest.live).toBe(true);
    expect(manifest.warnings.join(' ')).toContain('live stream');
  });
});

describe('durations', () => {
  it('reads a compound ISO 8601 duration', () => {
    // PT1H1M1.5S
    expect(mpd('duration-formats.mpd').durationSec).toBeCloseTo(3661.5, 5);
  });
});

describe('XML handling', () => {
  /**
   * The BaseURL is `…/pool/?token=abc&region=eu&v=2` (entity-escaped in the
   * XML). Resolving the relative `init.mp4` against it drops the query, because
   * RFC 3986 §5.3 says a relative reference replaces the base's query entirely.
   *
   * That is standard and every player does it, but it is worth pinning: a
   * packager that hides an auth token in a BaseURL query loses it on every
   * segment, which surfaces as blanket 403s at download time rather than as a
   * parse failure. Preserving the query would be the non-standard choice and
   * would corrupt the far more common case.
   */
  it('resolves relative references against BaseURL per RFC 3986, dropping its query', () => {
    const manifest = mpd('xml-entities-and-cdata.mpd');
    const variant = manifest.variants[0];
    expect(variant?.initSegment?.url).toBe('https://edge.example.invalid/pool/init.mp4');
  });

  it('parses past CDATA, comments containing tags, and self-closing elements', () => {
    const manifest = mpd('xml-entities-and-cdata.mpd');
    expect(manifest.variants).toHaveLength(1);
    expect(
      Array.isArray(manifest.variants[0]?.segments) && manifest.variants[0].segments,
    ).toHaveLength(2);
  });
});

describe('protection', () => {
  it('refuses a Widevine ContentProtection with an embedded pssh', () => {
    const manifest = mpd('content-protection-widevine.mpd');
    expect(manifest.protection.protected).toBe(true);
    expect(manifest.protection.protected && manifest.protection.reason).toContain('PSSH');
  });

  it('refuses a bare Common Encryption declaration with no key system', () => {
    expect(mpd('content-protection-cenc-only.mpd').protection.protected).toBe(true);
  });

  // A guard that only looked at the period it intends to download would miss
  // this — which is why the scan covers the whole document.
  it('refuses protection declared in a period v1 would not even download', () => {
    const manifest = mpd('content-protection-second-period.mpd');
    expect(manifest.protection.protected).toBe(true);
    expect(manifest.protection.protected && manifest.protection.reason).toContain('PlayReady');
  });

  it('refuses a pssh element with no enclosing ContentProtection', () => {
    const manifest = mpd('content-protection-orphan-pssh.mpd');
    expect(manifest.protection.protected).toBe(true);
    expect(manifest.protection.protected && manifest.protection.scheme).toBe('pssh');
  });

  it('leaves unprotected manifests alone', () => {
    expect(mpd('template-timeline-basic.mpd').protection).toEqual({ protected: false });
    expect(mpd('segment-base.mpd').protection).toEqual({ protected: false });
  });
});

describe('malformed input', () => {
  it('rejects XML that is not an MPD', () => {
    expect(() => parseMpd('<html><body/></html>', 'https://x.invalid/a.mpd')).toThrow(
      DashParseError,
    );
  });

  it('rejects text that is not XML at all', () => {
    expect(() => parseMpd('#EXTM3U\n#EXT-X-ENDLIST', 'https://x.invalid/a.mpd')).toThrow(
      DashParseError,
    );
  });

  it('rejects an MPD with no periods', () => {
    const empty = '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>';
    expect(() => parseMpd(empty, 'https://x.invalid/a.mpd')).toThrow(/no <Period>/);
  });

  it('rejects unclosed elements rather than guessing', () => {
    const broken = '<?xml version="1.0"?><MPD><Period><AdaptationSet></Period></MPD>';
    expect(() => parseMpd(broken, 'https://x.invalid/a.mpd')).toThrow(DashParseError);
  });
});
