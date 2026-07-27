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
  type HlsRendition,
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
  externalDownload?: {
    provider: 'youtube';
    url: string;
  };
  /** HLS video variant id -> the default audio rendition in the same group. */
  companionAudioByVariantId?: Record<string, string>;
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
  if (item.kind === 'youtube') return youtubeItem(item);

  let text: string;
  try {
    text = await fetchManifest(item.url, item.requestContext);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ResolveError(`Could not fetch the manifest: ${detail}`, error);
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

function youtubeItem(item: DetectedMedia): ResolvedItem {
  return {
    ...base(item, {
      variants: [
        {
          id: 'best',
          url: null,
          contentType: 'muxed',
          codec: null,
          width: null,
          height: null,
          bandwidth: null,
          durationSec: null,
          estimatedBytes: null,
          segments: [],
          initSegment: null,
        },
      ],
      protection: { protected: false },
      warnings: ['Download only videos you own or have permission to save.'],
      unsupported: false,
    }),
    externalDownload: { provider: 'youtube', url: item.url },
  };
}

function resolveHls(item: DetectedMedia, text: string): ResolvedItem {
  const parsed = parseHlsPlaylist(text, item.url);

  if (parsed.kind === 'master') {
    const audio = audioRenditionVariants(parsed.renditions);
    const preferredAudioByGroup = new Map<string, string>();
    for (const entry of audio) {
      if (entry.groupId !== null && !preferredAudioByGroup.has(entry.groupId)) {
        preferredAudioByGroup.set(entry.groupId, entry.variant.id);
      }
    }
    const companionAudioByVariantId = Object.fromEntries(
      Object.entries(parsed.audioGroupByVariantId).flatMap(([variantId, groupId]) => {
        const audioId = preferredAudioByGroup.get(groupId);
        return audioId === undefined ? [] : [[variantId, audioId]];
      }),
    );
    const resolved = base(item, {
      variants: [...parsed.variants, ...audio.map((entry) => entry.variant)],
      protection: parsed.protection,
      warnings: parsed.warnings,
      unsupported: parsed.variants.length === 0,
    });
    return Object.keys(companionAudioByVariantId).length === 0
      ? resolved
      : { ...resolved, companionAudioByVariantId };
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

function audioRenditionVariants(
  renditions: readonly HlsRendition[],
): { variant: Variant; groupId: string | null }[] {
  return renditions
    .filter(
      (
        rendition,
      ): rendition is HlsRendition & {
        uri: string;
      } => rendition.type === 'AUDIO' && rendition.uri !== null,
    )
    .toSorted(
      (a, b) =>
        Number(b.isDefault) - Number(a.isDefault) || Number(b.autoselect) - Number(a.autoselect),
    )
    .map((rendition, index) => ({
      groupId: rendition.groupId,
      variant: {
        id: `audio-${index}`,
        url: rendition.uri,
        contentType: 'audio' as const,
        codec: null,
        width: null,
        height: null,
        bandwidth: null,
        durationSec: null,
        estimatedBytes: null,
        segments: 'lazy' as const,
        initSegment: null,
      },
    }));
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
    const detail = error instanceof Error ? error.message : String(error);
    const label =
      variant.contentType === 'audio'
        ? 'companion audio'
        : variant.height === null
          ? variant.contentType
          : `${variant.height}p ${variant.contentType}`;
    throw new ResolveError(`Could not fetch the ${label} playlist: ${detail}`, error);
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
 * Resolves every rendition required for one user-facing selection.
 *
 * HLS and DASH can expose video and audio separately. The popup still offers a
 * single quality choice, while the job receives both tracks for the mux step.
 */
export async function resolveDownloadVariants(
  item: ResolvedItem,
  variant: Variant,
  fetchManifest: ManifestFetcher,
): Promise<Variant[]> {
  const primary = await resolveVariant(item, variant, fetchManifest);
  if (primary.contentType !== 'video') return [primary];

  const audio = companionAudioVariant(item, variant);
  if (!audio) return [primary];
  return [primary, await resolveVariant(item, audio, fetchManifest)];
}

/**
 * The audio track a video variant has to be downloaded with, if any.
 *
 * One decision used in two places — here and when the job's tracks are planned.
 * If those disagree, the job carries a track whose playlist was never fetched,
 * which stages an empty file and fails the mux with the video and audio left
 * side by side. A master with several audio groups (a sub and a dub, say) is
 * exactly where a "best audio overall" guess picks the wrong one.
 */
export function companionAudioVariant(item: ResolvedItem, variant: Variant): Variant | undefined {
  if (variant.contentType !== 'video') return undefined;

  const linkedAudioId = item.companionAudioByVariantId?.[variant.id];
  if (linkedAudioId !== undefined) {
    return item.variants.find((candidate) => candidate.id === linkedAudioId);
  }
  // An HLS variant that names no audio group carries its own audio; a DASH
  // Representation says nothing of the sort, so pair the best one available.
  return item.kind === 'hls' ? undefined : preferredAudioVariant(item.variants);
}

function preferredAudioVariant(variants: readonly Variant[]): Variant | undefined {
  return variants
    .filter((candidate) => candidate.contentType === 'audio')
    .toSorted((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0];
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

/** Hides companion audio tracks when they are already bundled into video picks. */
export function displayVariants(variants: readonly Variant[]): Variant[] {
  const sorted = sortVariants(variants);
  const audiovisual = sorted.filter((variant) => variant.contentType !== 'audio');
  return audiovisual.length > 0 ? audiovisual : sorted;
}

/** `1920x1080` / `1080p` / a codec, whichever is most informative. */
export function describeVariant(variant: Variant): string {
  if (variant.height !== null) return `${variant.height}p`;
  if (variant.contentType === 'audio') return 'Audio';
  if (variant.codec) return variant.codec;
  return variant.contentType === 'muxed' ? 'Original' : 'Video';
}
