// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
import { parseHlsPlaylist } from '@sluice/manifests';

/**
 * Returns every child media-playlist URL represented by an HLS master.
 *
 * These URLs are implementation details of the same user-facing video. Network
 * observation sees them independently, so the registry uses this list to fold
 * video qualities, alternate audio, and CDN-specific children into the master
 * card instead of presenting each request as another video.
 */
export function childPlaylistUrls(text: string, masterUrl: string): string[] {
  const parsed = parseHlsPlaylist(text, masterUrl);
  if (parsed.kind !== 'master') return [];

  return [
    ...parsed.variants.flatMap((variant) => (variant.url === null ? [] : [variant.url])),
    ...parsed.renditions.flatMap((rendition) => (rendition.uri === null ? [] : [rendition.uri])),
  ];
}
