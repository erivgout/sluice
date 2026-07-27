// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * i18n scaffolding — English only, per PLAN §6.
 *
 * The point of shipping this now rather than "when we translate" is that the
 * call sites are the expensive part. `t()` takes the English string inline as a
 * fallback so the source stays readable and a missing key degrades to correct
 * English rather than to a raw identifier like `popup_no_media_detected`.
 *
 * Adding a locale means adding `public/_locales/<code>/messages.json`. Nothing
 * in the code has to change.
 *
 * WXT generates the key union from `public/_locales/en/messages.json`, so a key
 * that does not exist is a type error rather than an empty string at runtime.
 */

/** Every key declared in the English messages file. */
export type MessageKey = Parameters<typeof browser.i18n.getMessage>[0];

/**
 * Looks up a message, falling back to the supplied English text.
 *
 * `browser.i18n` is absent in a plain page context during tests, so the lookup
 * is guarded rather than assumed.
 */
export function t(key: MessageKey, fallback: string, substitutions?: string[]): string {
  try {
    const message = browser.i18n?.getMessage(key, substitutions);
    if (message) return message;
  } catch {
    // Fall through to the English text.
  }
  return fallback;
}
