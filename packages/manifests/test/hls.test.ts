import { describe, expect, it } from 'vitest';
import { HlsParseError, applyMediaPlaylist, parseHlsPlaylist } from '../src/hls';
import type { HlsMasterPlaylist, HlsMediaPlaylist } from '../src/hls';
import { fixture, fixtureUrl } from './helpers';

function master(name: string): HlsMasterPlaylist {
  const parsed = parseHlsPlaylist(fixture(`hls/${name}`), fixtureUrl(name));
  if (parsed.kind !== 'master') throw new Error(`${name} parsed as ${parsed.kind}, wanted master`);
  return parsed;
}

function media(name: string): HlsMediaPlaylist {
  const parsed = parseHlsPlaylist(fixture(`hls/${name}`), fixtureUrl(name));
  if (parsed.kind !== 'media') throw new Error(`${name} parsed as ${parsed.kind}, wanted media`);
  return parsed;
}

describe('master playlists', () => {
  it('reads three variants with resolution, bandwidth and codec', () => {
    const playlist = master('master-basic.m3u8');
    expect(playlist.variants).toHaveLength(3);

    expect(playlist.variants[0]).toMatchObject({
      contentType: 'muxed',
      codec: 'avc1.4d401e',
      width: 640,
      height: 360,
      bandwidth: 800000,
      segments: 'lazy',
    });
    expect(playlist.variants[2]).toMatchObject({ width: 1920, height: 1080, bandwidth: 5000000 });
  });

  it('resolves variant URIs against the playlist URL, not the page', () => {
    const playlist = master('master-basic.m3u8');
    expect(playlist.variants[0]?.url).toBe('https://cdn.example.invalid/media/vod/low/index.m3u8');
  });

  // The case a split(',') attribute parser gets wrong.
  it('keeps a comma inside a quoted CODECS value', () => {
    const playlist = master('master-codecs-comma.m3u8');
    expect(playlist.variants).toHaveLength(1);
    expect(playlist.variants[0]?.codec).toBe('avc1.4d401f,mp4a.40.2');
    expect(playlist.variants[0]?.bandwidth).toBe(1500000);
    expect(playlist.variants[0]?.width).toBe(1280);
  });

  it('leaves absolute and protocol-relative URIs on their own host', () => {
    const playlist = master('master-absolute-uris.m3u8');
    expect(playlist.variants[0]?.url).toBe('https://edge.example.invalid/v2/480/index.m3u8');
    expect(playlist.variants[1]?.url).toBe('https://edge.example.invalid/v2/720/index.m3u8');
  });

  it('reads alternate audio renditions and marks the variants video-only', () => {
    const playlist = master('master-audio-group.m3u8');

    expect(playlist.renditions).toHaveLength(2);
    expect(playlist.renditions[0]).toMatchObject({
      type: 'AUDIO',
      groupId: 'aud',
      name: 'English',
      language: 'en',
      isDefault: true,
      autoselect: true,
      channels: 2,
      uri: 'https://cdn.example.invalid/media/vod/audio/en.m3u8',
    });
    expect(playlist.renditions[1]).toMatchObject({ language: 'de', isDefault: false });

    // Separate audio means two downloads that have to be muxed.
    expect(playlist.variants.map((variant) => variant.contentType)).toEqual(['video', 'video']);
    expect(playlist.audioGroupByVariantId).toEqual({ v0: 'aud', v1: 'aud' });
  });

  it('keeps variants muxed when the audio group has no URI of its own', () => {
    const playlist = master('master-muxed-audio-group.m3u8');
    expect(playlist.renditions[0]?.uri).toBeNull();
    expect(playlist.variants[0]?.contentType).toBe('muxed');
  });

  it('reads subtitle and closed-caption renditions without confusing them for audio', () => {
    const playlist = master('master-subtitles.m3u8');
    const types = playlist.renditions.map((rendition) => rendition.type);
    expect(types).toEqual(['AUDIO', 'SUBTITLES', 'CLOSED-CAPTIONS']);
    // A CLOSED-CAPTIONS rendition is in-band and carries no URI.
    expect(playlist.renditions[2]?.uri).toBeNull();
  });

  // The I-frame tag carries its URI as an attribute; if it were treated like
  // EXT-X-STREAM-INF it would swallow the next line and corrupt the list.
  it('ignores I-frame streams without disturbing the real variants', () => {
    const playlist = master('master-iframe-streams.m3u8');
    expect(playlist.variants).toHaveLength(1);
    expect(playlist.variants[0]?.url).toBe('https://cdn.example.invalid/media/vod/video/720.m3u8');
  });

  it('skips comments and blank lines between a tag and its URI', () => {
    const playlist = master('master-comments-and-blanks.m3u8');
    expect(playlist.variants).toHaveLength(2);
    expect(playlist.variants[0]?.url).toBe('https://cdn.example.invalid/media/vod/low/index.m3u8');
    expect(playlist.variants[1]?.url).toBe('https://cdn.example.invalid/media/vod/mid/index.m3u8');
  });
});

describe('media playlists', () => {
  it('reads segments, durations and the endlist', () => {
    const playlist = media('media-basic.m3u8');

    expect(playlist.live).toBe(false);
    expect(playlist.targetDurationSec).toBe(4);
    expect(playlist.mediaSequence).toBe(0);
    expect(playlist.segments).toHaveLength(4);
    expect(playlist.totalDurationSec).toBeCloseTo(14.5, 5);
    expect(playlist.segments[0]).toMatchObject({
      url: 'https://cdn.example.invalid/media/vod/seg_000.ts',
      durationSec: 4,
      sequence: 0,
      byteRange: null,
    });
    expect(playlist.segments[3]?.durationSec).toBe(2.5);
  });

  it('reads the duration from before the first comma of EXTINF', () => {
    const playlist = media('media-extinf-titles.m3u8');
    expect(playlist.segments.map((segment) => segment.durationSec)).toEqual([9.009, 9.009]);
  });

  it('numbers segments from EXT-X-MEDIA-SEQUENCE', () => {
    const playlist = media('media-sequence-offset.m3u8');
    expect(playlist.segments.map((segment) => segment.sequence)).toEqual([100, 101]);
  });

  it('resolves parent-relative and root-absolute segment URIs', () => {
    const playlist = media('media-relative-parents.m3u8');
    expect(playlist.segments.map((segment) => segment.url)).toEqual([
      'https://cdn.example.invalid/media/shared/seg_000.ts',
      'https://cdn.example.invalid/pool/seg_001.ts',
      'https://cdn.example.invalid/absolute/seg_002.ts',
    ]);
  });

  // Dropping a signed query string turns every segment fetch into a 403.
  it('preserves query strings on segment URIs', () => {
    const playlist = media('media-query-strings.m3u8');
    expect(playlist.segments[0]?.url).toBe(
      'https://cdn.example.invalid/media/vod/seg_000.ts?token=abc123&expires=1900000000',
    );
  });

  it('skips tags it does not implement rather than treating them as URIs', () => {
    const playlist = media('media-unknown-tags.m3u8');
    expect(playlist.segments).toHaveLength(2);
    expect(playlist.segments.map((segment) => segment.url)).toEqual([
      'https://cdn.example.invalid/media/vod/seg_000.ts',
      'https://cdn.example.invalid/media/vod/seg_001.ts',
    ]);
  });

  it('counts discontinuities', () => {
    const playlist = media('media-discontinuity.m3u8');
    expect(playlist.discontinuities).toBe(2);
    expect(playlist.segments).toHaveLength(3);
  });

  it('flags a playlist with no EXT-X-ENDLIST as live and warns', () => {
    const playlist = media('media-live-no-endlist.m3u8');
    expect(playlist.live).toBe(true);
    expect(playlist.warnings.join(' ')).toContain('live stream');
    expect(playlist.mediaSequence).toBe(1427);
  });
});

describe('byte ranges', () => {
  it('reads explicit offsets', () => {
    const playlist = media('media-byterange-explicit.m3u8');
    expect(playlist.segments.map((segment) => segment.byteRange)).toEqual([
      { offset: 0, length: 100000 },
      { offset: 100000, length: 120000 },
      { offset: 220000, length: 110000 },
    ]);
    // Every segment addresses the same file.
    const urls = new Set(playlist.segments.map((segment) => segment.url));
    expect(urls.size).toBe(1);
  });

  // RFC 8216 §4.3.2.2 — an omitted offset continues from the previous sub-range.
  it('continues from the previous range when the offset is omitted', () => {
    const playlist = media('media-byterange-implicit.m3u8');
    expect(playlist.segments.map((segment) => segment.byteRange)).toEqual([
      { offset: 0, length: 100000 },
      { offset: 100000, length: 120000 },
      { offset: 220000, length: 110000 },
    ]);
  });

  // The continuation cursor is per-resource, so a second file restarts at 0.
  it('tracks the continuation cursor separately for each file', () => {
    const playlist = media('media-byterange-two-files.m3u8');
    expect(playlist.segments.map((segment) => segment.byteRange)).toEqual([
      { offset: 0, length: 100000 },
      { offset: 100000, length: 50000 },
      { offset: 0, length: 80000 },
      { offset: 80000, length: 60000 },
    ]);
  });
});

describe('init segments', () => {
  it('reads EXT-X-MAP for fMP4 playlists', () => {
    const playlist = media('media-map-fmp4.m3u8');
    expect(playlist.initSegment).toMatchObject({
      url: 'https://cdn.example.invalid/media/vod/init.mp4',
      byteRange: null,
    });
    expect(playlist.segments).toHaveLength(2);
  });

  it('reads an EXT-X-MAP that is itself a byte range', () => {
    const playlist = media('media-map-byterange.m3u8');
    expect(playlist.initSegment?.byteRange).toEqual({ offset: 0, length: 1200 });
    // The first media segment continues after the init range.
    expect(playlist.segments[0]?.byteRange).toEqual({ offset: 1200, length: 98800 });
    expect(playlist.segments[1]?.byteRange).toEqual({ offset: 100000, length: 101000 });
  });
});

describe('protection', () => {
  it('refuses AES-128 even with KEYFORMAT=identity', () => {
    const playlist = media('media-key-aes128-identity.m3u8');
    expect(playlist.protection.protected).toBe(true);
  });

  it('refuses SAMPLE-AES', () => {
    expect(media('media-key-sample-aes.m3u8').protection.protected).toBe(true);
  });

  it('allows METHOD=NONE', () => {
    const playlist = media('media-key-none.m3u8');
    expect(playlist.protection).toEqual({ protected: false });
    expect(playlist.segments).toHaveLength(2);
  });

  // A guard reading only the first EXT-X-KEY would wave this through.
  it('refuses a playlist whose key rotates from NONE to AES-128 midway', () => {
    expect(media('media-key-rotating.m3u8').protection.protected).toBe(true);
  });

  it('refuses a master playlist with an EXT-X-SESSION-KEY key system', () => {
    expect(master('master-session-key-widevine.m3u8').protection.protected).toBe(true);
    expect(master('master-session-key-fairplay.m3u8').protection.protected).toBe(true);
  });
});

describe('malformed input', () => {
  it('rejects text that is not a playlist', () => {
    expect(() => parseHlsPlaylist('<html></html>', 'https://x.invalid/a')).toThrow(HlsParseError);
    expect(() => parseHlsPlaylist('', 'https://x.invalid/a')).toThrow(HlsParseError);
  });

  it('accepts CRLF line endings and a UTF-8 BOM', () => {
    // Constructed here rather than committed: .gitattributes normalises fixture
    // line endings to LF, so a CRLF fixture file could not survive a checkout.
    const text = `﻿${fixture('hls/media-basic.m3u8').replaceAll('\n', '\r\n')}`;
    const playlist = parseHlsPlaylist(text, fixtureUrl('media-basic.m3u8'));
    expect(playlist.kind).toBe('media');
    expect(playlist.kind === 'media' && playlist.segments).toHaveLength(4);
  });

  it('warns when a trailing EXT-X-STREAM-INF has no URI', () => {
    const text = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n';
    const playlist = parseHlsPlaylist(text, 'https://x.invalid/a.m3u8');
    expect(playlist.kind).toBe('master');
    expect(playlist.warnings.join(' ')).toContain('no URI line');
  });
});

describe('applyMediaPlaylist', () => {
  it('folds a resolved media playlist into its lazy variant', () => {
    const parent = master('master-basic.m3u8');
    const variant = parent.variants[1];
    expect(variant?.segments).toBe('lazy');

    const resolved = applyMediaPlaylist(variant!, media('media-basic.m3u8'));

    expect(resolved.segments).toHaveLength(4);
    expect(resolved.durationSec).toBeCloseTo(14.5, 5);
    // bandwidth (bits/s) / 8 * seconds
    expect(resolved.estimatedBytes).toBe(Math.round((2400000 / 8) * 14.5));
    // Identity is preserved.
    expect(resolved.id).toBe(variant!.id);
    expect(resolved.height).toBe(720);
  });
});
