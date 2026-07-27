// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
import { normalizeUrl } from './detect';

export function manifestCacheKey(tabId: number, url: string): string {
  return `${tabId}:${url}`;
}

/**
 * Finds a response cloned from the page's successful manifest request.
 *
 * Signed HLS URLs often rotate only token/session query parameters. Exact URLs
 * remain the safest match, but a same-tab, same-origin, same-path response is
 * also the same rendition and avoids repeating a single-use request.
 */
export function findCapturedManifest(
  manifests: ReadonlyMap<string, string>,
  tabId: number,
  url: string,
): string | undefined {
  const normalized = normalizeUrl(url);
  const exact = manifests.get(manifestCacheKey(tabId, normalized));
  if (exact !== undefined) return exact;

  const wantedPath = manifestPathKey(normalized);
  if (wantedPath === null) return undefined;

  const prefix = `${tabId}:`;
  let captured: string | undefined;
  for (const [key, text] of manifests) {
    if (!key.startsWith(prefix)) continue;
    if (manifestPathKey(key.slice(prefix.length)) === wantedPath) captured = text;
  }
  return captured;
}

function manifestPathKey(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}
