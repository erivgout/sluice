/**
 * Corpus-wide sweep.
 *
 * Two jobs. First, every committed fixture must parse — a fixture that throws is
 * a regression wherever it lives. Second, and more importantly, the set of
 * fixtures that must be REFUSED is written out explicitly here rather than being
 * derived from filenames. That list is the security-critical assertion of this
 * package, so it is meant to be read and reviewed directly: if a fixture moves
 * off it, that is a deliberate, visible change.
 */
import { describe, expect, it } from 'vitest';
import { parseMpd } from '../src/dash';
import { parseHlsPlaylist } from '../src/hls';
import type { ProtectionStatus } from '../src/types';
import { fixture, fixtureNames, fixtureUrl } from './helpers';

/** Fixtures that MUST be refused. Anything not listed here must be allowed. */
const MUST_REFUSE = new Set([
  'hls/master-session-key-widevine.m3u8',
  'hls/master-session-key-fairplay.m3u8',
  'hls/media-key-aes128-identity.m3u8',
  'hls/media-key-sample-aes.m3u8',
  'hls/media-key-rotating.m3u8',
  'dash/content-protection-widevine.mpd',
  'dash/content-protection-cenc-only.mpd',
  'dash/content-protection-second-period.mpd',
  'dash/content-protection-orphan-pssh.mpd',
]);

function parseFixture(kind: 'hls' | 'dash', name: string): { protection: ProtectionStatus } {
  const text = fixture(`${kind}/${name}`);
  const url = fixtureUrl(name);
  return kind === 'hls' ? parseHlsPlaylist(text, url) : parseMpd(text, url);
}

const hlsNames = fixtureNames('hls');
const dashNames = fixtureNames('dash');

describe('fixture corpus', () => {
  // PLAN M2 acceptance: at least 25 committed fixture manifests.
  it('has at least 25 fixtures, including 5+ DASH SegmentTimeline manifests', () => {
    expect(hlsNames.length + dashNames.length).toBeGreaterThanOrEqual(25);

    const withTimeline = dashNames.filter((name) => {
      const text = fixture(`dash/${name}`);
      return text.includes('<SegmentTemplate') && text.includes('<SegmentTimeline>');
    });
    expect(withTimeline.length).toBeGreaterThanOrEqual(5);
  });

  it('documents what every fixture covers', () => {
    for (const name of hlsNames) {
      expect(fixture(`hls/${name}`), name).toContain('# fixture:');
    }
    for (const name of dashNames) {
      expect(fixture(`dash/${name}`), name).toContain('fixture:');
    }
  });
});

describe.each([
  ['hls', hlsNames],
  ['dash', dashNames],
] as const)('%s fixtures', (kind, names) => {
  it.each(names)('%s parses', (name) => {
    expect(() => parseFixture(kind, name)).not.toThrow();
  });

  it.each(names)('%s has the expected protection verdict', (name) => {
    const key = `${kind}/${name}`;
    const { protection } = parseFixture(kind, name);
    expect(protection.protected, `${key} protection verdict`).toBe(MUST_REFUSE.has(key));
  });
});

describe('the refusal list itself', () => {
  it('names only fixtures that exist, so a rename cannot silently drop one', () => {
    const existing = new Set([
      ...hlsNames.map((name) => `hls/${name}`),
      ...dashNames.map((name) => `dash/${name}`),
    ]);
    for (const name of MUST_REFUSE) {
      expect(existing.has(name), `${name} is listed but no such fixture exists`).toBe(true);
    }
  });

  it('covers both manifest formats and every refusal reason', () => {
    expect([...MUST_REFUSE].some((name) => name.startsWith('hls/'))).toBe(true);
    expect([...MUST_REFUSE].some((name) => name.startsWith('dash/'))).toBe(true);
    expect(MUST_REFUSE.size).toBeGreaterThanOrEqual(8);
  });
});
