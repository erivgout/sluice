// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Turning a `DetectedMedia` into a parsed `MediaItem` — the M1 → M2 upgrade.
 *
 * Fetching is injected rather than imported so this stays testable without a
 * browser, and so the request context captured at detection time is replayed on
 * every fetch. A CDN that 403s a manifest request missing its `Referer` will do
 * the same to the segment requests later, so the same fetcher is used for both.
 */
import {
  applyMediaPlaylist,
  parseHlsPlaylist,
  parseMpd,
  type MediaItem,
  type ProtectionStatus,
  type RequestContext,
  type Variant,
} from '@sluice/manifests';
import { filenameOf } from './detect';
import type { DetectedMedia } from './types';

/** Fetches a manifest as text, replaying the captured request context. */
export type ManifestFetcher = (url: string, context: RequestContext) => Promise<string>;

export type ResolvedItem = MediaItem & {
  /** Non-fatal notes from the parser: live streams, truncated periods, and so on. */
  warnings: string[];
  /** True when the source cannot be downloaded at all in v1. */
  unsupported: boolean;
  /** Original response metadata used by the direct-file download path. */
  directDownload?: {
    url: string;
    contentType: string | null;
    expectedBytes: number | null;
  };
};

export class ResolveError extends Error {
  override readonly name = 'ResolveError';
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
  }
}

/**
 * Fetches and parses a detected item's manifest.
 *
 * Progressive media has no manifest, so it becomes a single-variant item
 * directly. HLS and DASH are fetched and parsed; a protected result is returned
 * with its variants intact but `protection.protected` set, and it is the
 * caller's job never to offer it for download.
 */
export async function resolveMedia(
  item: DetectedMedia,
  fetchManifest: ManifestFetcher,
): Promise<ResolvedItem> {
  if (item.kind === 'progressive') return progressiveItem(item);

  let text: string;
  try {
    text = await fetchManifest(item.url, item.requestContext);
  } catch (error) {
    throw new ResolveError(
      `Could not fetch the manifest. The server may require the original page's cookies or headers.`,
      error,
    );
  }

  try {
    return item.kind === 'hls' ? resolveHls(item, text) : resolveDash(item, text);
  } catch (error) {
    throw new ResolveError(
      error instanceof Error ? error.message : 'The manifest could not be parsed.',
      error,
    );
  }
}

function resolveHls(item: DetectedMedia, text: string): ResolvedItem {
  const parsed = parseHlsPlaylist(text, item.url);

  if (parsed.kind === 'master') {
    return base(item, {
      variants: parsed.variants,
      protection: parsed.protection,
      warnings: parsed.warnings,
      unsupported: parsed.variants.length === 0,
    });
  }

  // A media playlist fetched directly is a single variant that is already
  // resolved — there is no master to lazily expand.
  const variant = applyMediaPlaylist(
    {
      id: 'v0',
      url: item.url,
      contentType: 'muxed',
      codec: null,
      width: null,
      height: null,
      bandwidth: null,
      durationSec: null,
      estimatedBytes: null,
      segments: 'lazy',
      initSegment: null,
    },
    parsed,
  );

  return base(item, {
    variants: [variant],
    protection: parsed.protection,
    warnings: parsed.warnings,
    unsupported: parsed.live || parsed.segments.length === 0,
  });
}

function resolveDash(item: DetectedMedia, text: string): ResolvedItem {
  const parsed = parseMpd(text, item.url);
  return base(item, {
    variants: parsed.variants,
    protection: parsed.protection,
    warnings: parsed.warnings,
    unsupported: parsed.live || parsed.variants.length === 0,
  });
}

function progressiveItem(item: DetectedMedia): ResolvedItem {
  return {
    ...base(item, {
      variants: [
        {
          id: 'v0',
          url: item.url,
          contentType: 'muxed',
          codec: null,
          width: null,
          height: null,
          bandwidth: null,
          durationSec: null,
          estimatedBytes: item.contentLength,
          segments: [{ url: item.url, byteRange: null, durationSec: null, sequence: 0 }],
          initSegment: null,
        },
      ],
      // A direct file has no manifest and therefore no protection declaration to
      // read. That is not the same as having checked one, but there is nothing
      // here that could carry an EME key system.
      protection: { protected: false },
      warnings: [],
      unsupported: false,
    }),
    directDownload: {
      url: item.url,
      contentType: item.contentType,
      expectedBytes: item.contentLength,
    },
  };
}

function base(
  item: DetectedMedia,
  rest: {
    variants: Variant[];
    protection: ProtectionStatus;
    warnings: string[];
    unsupported: boolean;
  },
): ResolvedItem {
  return {
    id: item.id,
    kind: item.kind,
    pageUrl: item.pageUrl,
    manifestUrl: item.url,
    title: item.title ?? filenameOf(item.url),
    requestContext: item.requestContext,
    ...rest,
  };
}

/**
 * Expands a `'lazy'` variant into concrete segments.
 *
 * HLS master playlists list variants without segments so that showing the list
 * costs one fetch rather than N. This is the second stage, run only for the
 * variant the user actually picked (PLAN §5.3). DASH variants arrive resolved,
 * so they pass straight through.
 */
export async function resolveVariant(
  item: ResolvedItem,
  variant: Variant,
  fetchManifest: ManifestFetcher,
): Promise<Variant> {
  if (Array.isArray(variant.segments)) return variant;
  if (variant.url === null) {
    throw new ResolveError('That variant has no playlist URL, so its segments cannot be listed.');
  }

  let text: string;
  try {
    text = await fetchManifest(variant.url, item.requestContext);
  } catch (error) {
    throw new ResolveError('Could not fetch the media playlist for that variant.', error);
  }

  const parsed = parseHlsPlaylist(text, variant.url);
  if (parsed.kind !== 'media') {
    throw new ResolveError('Expected a media playlist but got a master playlist.');
  }
  // The media playlist can declare its own encryption even when the master did
  // not, so the guard runs again here rather than trusting the earlier verdict.
  if (parsed.protection.protected) {
    throw new ResolveError(`Protected content — ${parsed.protection.reason}`);
  }
  if (parsed.live) {
    throw new ResolveError('This is a live stream, which sluice does not support in v1.');
  }

  return applyMediaPlaylist(variant, parsed);
}

/**
 * Orders variants for display: video by height then bandwidth (best first),
 * then muxed, then audio-only. The list is what the user picks from, so the
 * thing they most likely want belongs at the top.
 */
export function sortVariants(variants: readonly Variant[]): Variant[] {
  const rank = { video: 0, muxed: 1, audio: 2 } as const;
  return [...variants].toSorted((a, b) => {
    if (rank[a.contentType] !== rank[b.contentType]) {
      return rank[a.contentType] - rank[b.contentType];
    }
    return (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
  });
}

/** `1920x1080` / `1080p` / a codec, whichever is most informative. */
export function describeVariant(variant: Variant): string {
  if (variant.height !== null) return `${variant.height}p`;
  if (variant.contentType === 'audio') return 'Audio';
  return variant.codec ?? 'Unknown';
}
