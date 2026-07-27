// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * User settings.
 *
 * Deliberately small. Every option here is one the plan calls for and that a
 * user has a real reason to change; anything that only exists because it was
 * easy to make configurable is a maintenance cost and a support question.
 */
import { MAX_CONCURRENCY, MIN_CONCURRENCY, clampConcurrency } from '@sluice/engine';

export const SETTINGS_KEY = 'settings';

export type Settings = {
  /** In-flight segment requests. PLAN §5.6: default 6, configurable 1–16. */
  concurrency: number;
  /**
   * Output filename pattern. `{title}` is the page or manifest title, `{height}`
   * the picked variant's height, `{date}` the download date. Anything unknown is
   * left alone rather than silently emptied.
   */
  filenameTemplate: string;
  /**
   * Where finished files go, if not the browser's download directory. Must be
   * inside the host's allow-list, so an empty value — meaning "wherever the
   * browser puts downloads" — is the only one guaranteed to work.
   */
  outputDirectory: string;
  /** Ask before starting a download that will need the companion app. */
  warnWithoutHost: boolean;
};

export const DEFAULT_SETTINGS: Settings = {
  concurrency: 6,
  filenameTemplate: '{title}',
  outputDirectory: '',
  warnWithoutHost: true,
};

/** Reads settings, falling back to defaults for anything missing or invalid. */
export async function loadSettings(): Promise<Settings> {
  try {
    const stored = await browser.storage.local.get(SETTINGS_KEY);
    return normalizeSettings(stored[SETTINGS_KEY]);
  } catch {
    // A storage failure must not stop a download; defaults are always usable.
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * UI controls save independently and can change faster than storage responds.
 * Serialize their read-modify-write cycles so two quick edits cannot both read
 * the same old value and make the later write erase the earlier one.
 */
let settingsWriteQueue: Promise<void> = Promise.resolve();

export function saveSettings(settings: Partial<Settings>): Promise<Settings> {
  const operation = settingsWriteQueue.then(async () => {
    const merged = normalizeSettings({ ...(await loadSettings()), ...settings });
    await browser.storage.local.set({ [SETTINGS_KEY]: merged });
    return merged;
  });
  // A failed write must not poison every future attempt.
  settingsWriteQueue = operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}

/**
 * Coerces anything read from storage into valid settings.
 *
 * Storage is not a trusted schema: it survives extension upgrades, so a value
 * written by an older version can be any shape at all.
 */
export function normalizeSettings(raw: unknown): Settings {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<Settings>;

  return {
    concurrency: clampConcurrency(
      typeof input.concurrency === 'number' ? input.concurrency : undefined,
    ),
    filenameTemplate:
      typeof input.filenameTemplate === 'string' && input.filenameTemplate.trim() !== ''
        ? input.filenameTemplate
        : DEFAULT_SETTINGS.filenameTemplate,
    outputDirectory:
      typeof input.outputDirectory === 'string'
        ? input.outputDirectory.trim()
        : DEFAULT_SETTINGS.outputDirectory,
    warnWithoutHost:
      typeof input.warnWithoutHost === 'boolean'
        ? input.warnWithoutHost
        : DEFAULT_SETTINGS.warnWithoutHost,
  };
}

export type TemplateValues = {
  title: string;
  height: number | null;
  date: Date;
};

/**
 * Expands a filename template. Unknown placeholders are left verbatim, so a
 * typo is visible rather than silently producing "My Video ..mp4".
 *
 * The result still goes through `SafeFilename`; this only decides the text.
 */
export function applyTemplate(template: string, values: TemplateValues): string {
  const substitutions: Record<string, string> = {
    title: values.title,
    height: values.height === null ? '' : `${values.height}p`,
    date: values.date.toISOString().slice(0, 10),
  };

  const expanded = template.replaceAll(/\{(\w+)\}/g, (whole, key: string) =>
    key in substitutions ? (substitutions[key] ?? '') : whole,
  );

  // A template of only unknown or empty placeholders would leave nothing.
  const trimmed = expanded.replaceAll(/\s+/g, ' ').trim();
  return trimmed === '' ? values.title : trimmed;
}

export { MAX_CONCURRENCY, MIN_CONCURRENCY };
