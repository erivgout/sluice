import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS,
  SETTINGS_KEY,
  applyTemplate,
  normalizeSettings,
  saveSettings,
} from './settings';

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Storage survives extension upgrades, so anything read back from it can be any
 * shape at all — including one written by a version that no longer exists.
 */
describe('normalizeSettings', () => {
  it('returns the defaults for nothing', () => {
    expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({})).toEqual(DEFAULT_SETTINGS);
  });

  it('survives values of entirely the wrong type', () => {
    expect(
      normalizeSettings({
        concurrency: 'lots',
        filenameTemplate: 42,
        outputDirectory: [],
        warnWithoutHost: 'yes',
      }),
    ).toEqual(DEFAULT_SETTINGS);
  });

  it('clamps concurrency into the supported range', () => {
    expect(normalizeSettings({ concurrency: 0 }).concurrency).toBe(1);
    expect(normalizeSettings({ concurrency: 999 }).concurrency).toBe(16);
    expect(normalizeSettings({ concurrency: 8 }).concurrency).toBe(8);
  });

  it('rejects an empty filename template rather than producing unnamed files', () => {
    expect(normalizeSettings({ filenameTemplate: '   ' }).filenameTemplate).toBe(
      DEFAULT_SETTINGS.filenameTemplate,
    );
  });

  it('keeps valid values', () => {
    expect(
      normalizeSettings({
        concurrency: 12,
        filenameTemplate: '{title} {height}',
        outputDirectory: '  /home/u/Videos  ',
        warnWithoutHost: false,
      }),
    ).toEqual({
      concurrency: 12,
      filenameTemplate: '{title} {height}',
      outputDirectory: '/home/u/Videos',
      warnWithoutHost: false,
    });
  });
});

describe('applyTemplate', () => {
  const values = { title: 'Episode 1', height: 1080, date: new Date('2026-03-04T12:00:00Z') };

  it('substitutes the known placeholders', () => {
    expect(applyTemplate('{title}', values)).toBe('Episode 1');
    expect(applyTemplate('{title} {height}', values)).toBe('Episode 1 1080p');
    expect(applyTemplate('{date} {title}', values)).toBe('2026-03-04 Episode 1');
  });

  // A typo should be visible, not silently produce "Episode 1 ..mp4".
  it('leaves an unknown placeholder verbatim', () => {
    expect(applyTemplate('{title} {nope}', values)).toBe('Episode 1 {nope}');
  });

  it('drops an empty height without leaving a gap', () => {
    expect(applyTemplate('{title} {height}', { ...values, height: null })).toBe('Episode 1');
  });

  it('falls back to the title when a template would yield nothing', () => {
    expect(applyTemplate('{height}', { ...values, height: null })).toBe('Episode 1');
  });

  it('passes literal text through', () => {
    expect(applyTemplate('archive - {title}', values)).toBe('archive - Episode 1');
  });
});

describe('saveSettings', () => {
  it('does not lose concurrent edits from independent controls', async () => {
    let stored = { ...DEFAULT_SETTINGS };
    vi.stubGlobal('browser', {
      storage: {
        local: {
          get: vi.fn(async () => ({ [SETTINGS_KEY]: { ...stored } })),
          set: vi.fn(async (value: Record<string, typeof DEFAULT_SETTINGS>) => {
            // Yield once so an implementation without serialization reliably
            // lets every caller read the same stale snapshot.
            await Promise.resolve();
            const next = value[SETTINGS_KEY];
            if (!next) throw new Error('settings value missing');
            stored = { ...next };
          }),
        },
      },
    });

    await Promise.all([
      saveSettings({ concurrency: 8 }),
      saveSettings({ filenameTemplate: '{title}-browser-smoke' }),
      saveSettings({ warnWithoutHost: false }),
    ]);

    expect(stored).toEqual({
      ...DEFAULT_SETTINGS,
      concurrency: 8,
      filenameTemplate: '{title}-browser-smoke',
      warnWithoutHost: false,
    });
  });
});
