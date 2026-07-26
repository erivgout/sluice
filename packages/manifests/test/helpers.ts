import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** Reads a fixture, e.g. `hls/master-basic.m3u8`. */
export function fixture(relativePath: string): string {
  return readFileSync(join(FIXTURES, relativePath), 'utf8');
}

/** Fixture file names under `hls/` or `dash/`, sorted. */
export function fixtureNames(kind: 'hls' | 'dash'): string[] {
  return readdirSync(join(FIXTURES, kind))
    .filter((name) => name.endsWith('.m3u8') || name.endsWith('.mpd'))
    .toSorted();
}

/**
 * A plausible URL to have fetched a fixture from. Relative-URI resolution is
 * against this, so it deliberately sits two directories deep — a fixture using
 * `../` needs somewhere to climb to.
 */
export function fixtureUrl(name: string): string {
  return `https://cdn.example.invalid/media/vod/${name}`;
}
