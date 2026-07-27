// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Core data model shared by the parsers, the download engine and the UI.
 *
 * These types are the contract between milestones: the manifest parsers (M2)
 * produce `MediaItem`s, the engine (M3) consumes `Variant.segments`, and the
 * native host (M4) receives paths derived from them. Changing a field here is a
 * cross-cutting change — see PLAN §5.1.
 */

export type MediaKind = 'progressive' | 'hls' | 'dash' | 'youtube';

export type ContentType = 'video' | 'audio' | 'muxed';

/** A single addressable byte range within a segment URL. */
export type ByteRange = {
  offset: number;
  length: number;
};

export type Segment = {
  url: string;
  /** Present for `EXT-X-BYTERANGE` and DASH `SegmentBase`/`Initialization` ranges. */
  byteRange: ByteRange | null;
  durationSec: number | null;
  /** Media sequence number; monotonic within a variant, used for on-disk ordering. */
  sequence: number;
};

/**
 * `segments: 'lazy'` means the variant came from a master/multi-variant manifest
 * and its media playlist has not been fetched yet. Resolve only the variant the
 * user actually picks — see PLAN §5.3.
 */
export type Variant = {
  id: string;
  /**
   * Where this variant's own manifest lives — the media playlist URI for HLS,
   * the manifest URL for DASH. Required to resolve a `'lazy'` variant later;
   * without it the segment list can never be fetched.
   */
  url: string | null;
  contentType: ContentType;
  /** RFC 6381 codec string, e.g. `avc1.640028`. */
  codec: string | null;
  width: number | null;
  height: number | null;
  /** Bits per second. */
  bandwidth: number | null;
  durationSec: number | null;
  estimatedBytes: number | null;
  segments: Segment[] | 'lazy';
  /** `EXT-X-MAP` (HLS) or `<Initialization>` (DASH). */
  initSegment: Segment | null;
};

/**
 * The result of the protection guard. `protected: true` is terminal: the item is
 * refused, and there is deliberately no override path (PLAN §5.5).
 */
export type ProtectionStatus =
  { protected: false } | { protected: true; scheme: string; reason: string };

/**
 * Everything needed to replay the original request against the CDN. Captured at
 * detection time, because many CDNs 403 without it (PLAN §5.2).
 */
export type RequestContext = {
  /** Originating browser location used for a page-frame fetch when available. */
  tabId?: number;
  frameId?: number;
  referer: string | null;
  origin: string | null;
  userAgent: string | null;
  /** Auth/token headers matched by the capture allow-list. */
  extraHeaders: Record<string, string>;
  /** Firefox container identity, so segment fetches use the same cookie jar. */
  cookieStoreId: string | null;
  /**
   * Chromium CHIPS key for a player embedded under another top-level site.
   * Cookie values are looked up only when a request starts and are never stored
   * in the registry or job.
   */
  cookiePartitionKey?: {
    topLevelSite?: string | undefined;
    hasCrossSiteAncestor?: boolean | undefined;
  } | null;
};

export type MediaItem = {
  /** Stable hash of (tabId, manifestUrl). */
  id: string;
  kind: MediaKind;
  pageUrl: string;
  manifestUrl: string;
  /** Best-effort from the page `<title>` / `og:title`. */
  title: string | null;
  variants: Variant[];
  protection: ProtectionStatus;
  requestContext: RequestContext;
};
