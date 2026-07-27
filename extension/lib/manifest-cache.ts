// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
import { mediaIdentityUrl, normalizeUrl } from './detect';

export function manifestCacheKey(tabId: number, url: string): string {
  return `${tabId}:${url}`;
}

/**
 * Finds a response cloned from the page's successful manifest request.
 *
 * Signed HLS URLs often rotate only token/session query parameters. Exact URLs
 * remain the safest match, but a same-tab response whose media identity matches
 * is the same playlist and avoids repeating a single-use request.
 *
 * Identity, not path: services that select a rendition with a query parameter
 * (`index.m3u8?quality=1080`) give every quality the same path, and answering a
 * 1080p request with the 480p body the player happened to fetch would silently
 * download the wrong video.
 */
export function findCapturedManifest(
  manifests: ReadonlyMap<string, string>,
  tabId: number,
  url: string,
): string | undefined {
  const normalized = normalizeUrl(url);
  const exact = manifests.get(manifestCacheKey(tabId, normalized));
  if (exact !== undefined) return exact;

  const wanted = mediaIdentityUrl(normalized);
  const prefix = `${tabId}:`;
  let captured: string | undefined;
  for (const [key, text] of manifests) {
    if (!key.startsWith(prefix)) continue;
    if (mediaIdentityUrl(key.slice(prefix.length)) === wanted) captured = text;
  }
  return captured;
}
