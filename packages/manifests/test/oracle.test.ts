/**
 * Cross-check against independent parsers — PLAN §3 and the M2 acceptance
 * criteria. `m3u8-parser` and `mpd-parser` are dev dependencies used purely as
 * oracles here; nothing in `src/` imports them.
 *
 * The value is catching places where our reading of a manifest is *plausible but
 * wrong*. Our own tests assert what we believe the answer is, which is no help
 * when the belief is the bug.
 *
 * Where we deliberately differ, the fixture is excluded with a stated reason
 * rather than the assertion being weakened — a silent divergence is exactly what
 * this file exists to prevent.
 */
import { Parser as M3u8Parser } from 'm3u8-parser';
import { parse as parseMpdOracle } from 'mpd-parser';
import { describe, expect, it } from 'vitest';
import { parseMpd } from '../src/dash';
import { parseHlsPlaylist } from '../src/hls';
import { resolveUrl } from '../src/url';
import { fixture, fixtureNames, fixtureUrl } from './helpers';

function oracleHls(text: string) {
  const parser = new M3u8Parser();
  parser.push(text);
  parser.end();
  return parser.manifest;
}

/**
 * Fixtures where we knowingly disagree with the oracle, and why. Each entry is a
 * documented product decision, not a bug being papered over.
 */
const HLS_EXCLUSIONS: Record<string, string> = {
  // m3u8-parser reports the trailing STREAM-INF as a variant with an undefined
  // URI. We drop it and warn, because a variant with no URI is not downloadable.
  'master-iframe-streams.m3u8':
    'we drop I-frame-only streams entirely; the oracle keeps them in a separate list',
};

const DASH_EXCLUSIONS: Record<string, string> = {
  'multi-period.mpd':
    'the oracle concatenates all periods; PLAN §5.4 has v1 read period 0 and warn',
  'content-protection-second-period.mpd': 'multi-period, as above',
  'live-dynamic.mpd': 'the oracle computes a live window from wall-clock time; we refuse live',
  'segment-base.mpd':
    'SegmentBase needs the sidx box to enumerate sub-segments; we download the whole file instead',
  'segment-list-ranges.mpd':
    'the oracle models byte-range SegmentURLs differently; our own tests pin the inclusive-range conversion',
};

describe('HLS cross-check against m3u8-parser', () => {
  const names = fixtureNames('hls').filter((name) => !(name in HLS_EXCLUSIONS));

  it.each(names)('%s agrees with the oracle', (name) => {
    const text = fixture(`hls/${name}`);
    const url = fixtureUrl(name);
    const ours = parseHlsPlaylist(text, url);
    const theirs = oracleHls(text);

    if (ours.kind === 'master') {
      const theirVariants = theirs.playlists ?? [];
      expect(ours.variants).toHaveLength(theirVariants.length);

      for (const [index, variant] of ours.variants.entries()) {
        const other = theirVariants[index];
        expect(variant.bandwidth, `${name} variant ${index} bandwidth`).toBe(
          other?.attributes?.BANDWIDTH ?? null,
        );
        expect(variant.width, `${name} variant ${index} width`).toBe(
          other?.attributes?.RESOLUTION?.width ?? null,
        );
        expect(variant.height, `${name} variant ${index} height`).toBe(
          other?.attributes?.RESOLUTION?.height ?? null,
        );
        // The oracle leaves URIs unresolved, so resolve theirs the same way.
        expect(variant.url, `${name} variant ${index} url`).toBe(
          resolveUrl(String(other?.uri ?? ''), url),
        );
      }
      return;
    }

    const theirSegments = theirs.segments ?? [];
    expect(ours.segments, `${name} segment count`).toHaveLength(theirSegments.length);
    expect(ours.live, `${name} live`).toBe(!theirs.endList);

    for (const [index, segment] of ours.segments.entries()) {
      const other = theirSegments[index];
      expect(segment.url, `${name} segment ${index} url`).toBe(
        resolveUrl(String(other?.uri ?? ''), url),
      );
      expect(segment.durationSec, `${name} segment ${index} duration`).toBeCloseTo(
        other?.duration ?? 0,
        5,
      );

      if (other?.byterange) {
        expect(segment.byteRange, `${name} segment ${index} byterange`).toEqual({
          offset: other.byterange.offset,
          length: other.byterange.length,
        });
      }
    }

    if (theirs.segments?.[0]?.map?.uri !== undefined) {
      expect(ours.initSegment?.url, `${name} init segment`).toBe(
        resolveUrl(String(theirs.segments[0].map.uri), url),
      );
    }
  });
});

describe('DASH cross-check against mpd-parser', () => {
  const names = fixtureNames('dash').filter((name) => !(name in DASH_EXCLUSIONS));

  it.each(names)('%s agrees with the oracle', (name) => {
    const text = fixture(`dash/${name}`);
    const url = fixtureUrl(name);
    const ours = parseMpd(text, url);
    const theirs = parseMpdOracle(text, { manifestUri: url });

    // mpd-parser keeps audio in mediaGroups; ours are all variants, so compare
    // the video side, which both model the same way.
    const ourVideo = ours.variants.filter((variant) => variant.contentType === 'video');
    const theirVideo = theirs.playlists ?? [];

    expect(ourVideo, `${name} video representation count`).toHaveLength(theirVideo.length);

    for (const [index, variant] of ourVideo.entries()) {
      const other = theirVideo[index];
      expect(variant.bandwidth, `${name} rep ${index} bandwidth`).toBe(
        other?.attributes?.BANDWIDTH ?? null,
      );
      expect(variant.width, `${name} rep ${index} width`).toBe(
        other?.attributes?.RESOLUTION?.width ?? null,
      );
      expect(variant.height, `${name} rep ${index} height`).toBe(
        other?.attributes?.RESOLUTION?.height ?? null,
      );

      const ourSegments = Array.isArray(variant.segments) ? variant.segments : [];
      const theirSegments = other?.segments ?? [];
      expect(ourSegments, `${name} rep ${index} segment count`).toHaveLength(theirSegments.length);

      for (const [segmentIndex, segment] of ourSegments.entries()) {
        expect(segment.url, `${name} rep ${index} segment ${segmentIndex}`).toBe(
          theirSegments[segmentIndex]?.resolvedUri,
        );
      }
    }

    if (typeof theirs.duration === 'number' && ours.durationSec !== null) {
      expect(ours.durationSec, `${name} duration`).toBeCloseTo(theirs.duration, 3);
    }
  });
});

describe('exclusions', () => {
  it('name fixtures that exist, so a rename cannot quietly widen them', () => {
    const hls = new Set(fixtureNames('hls'));
    const dash = new Set(fixtureNames('dash'));
    for (const name of Object.keys(HLS_EXCLUSIONS)) expect(hls.has(name), name).toBe(true);
    for (const name of Object.keys(DASH_EXCLUSIONS)) expect(dash.has(name), name).toBe(true);
  });

  it('each carry a stated reason', () => {
    for (const reason of [...Object.values(HLS_EXCLUSIONS), ...Object.values(DASH_EXCLUSIONS)]) {
      expect(reason.length).toBeGreaterThan(20);
    }
  });
});
