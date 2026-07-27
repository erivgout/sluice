// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * URI resolution.
 *
 * Manifest URIs resolve against the *manifest's* URL, never the page's — a
 * playlist at `https://cdn/a/b/index.m3u8` referencing `seg.ts` means
 * `https://cdn/a/b/seg.ts`, whatever page happened to load it. Getting this
 * wrong produces 404s that look like server problems.
 */

/**
 * Resolves `reference` against `base`. Returns the reference unchanged when the
 * base is unusable, so a malformed manifest degrades rather than throwing.
 */
export function resolveUrl(reference: string, base: string): string {
  const trimmed = reference.trim();
  try {
    return new URL(trimmed, base).toString();
  } catch {
    return trimmed;
  }
}

/**
 * Joins a DASH `<BaseURL>` onto what it inherits. A BaseURL may be absolute, or
 * relative to the enclosing element's own base, and they nest arbitrarily deep.
 */
export function resolveBaseUrl(baseUrl: string | null, inherited: string): string {
  if (baseUrl === null) return inherited;
  const trimmed = baseUrl.trim();
  if (trimmed === '') return inherited;
  return resolveUrl(trimmed, inherited);
}
