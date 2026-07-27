// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
import type { MediaKind, RequestContext } from '@sluice/manifests';

/**
 * What we know about a piece of media at *detection* time, before any manifest
 * has been fetched or parsed.
 *
 * This is deliberately not `MediaItem` (PLAN §5.1). A `MediaItem` carries
 * `variants` and a `ProtectionStatus`, and neither can be known until M2 fetches
 * and parses the manifest. Claiming `protection: { protected: false }` here
 * would be asserting something we have not checked — on the one question where
 * guessing is unacceptable. M2 upgrades a `DetectedMedia` into a `MediaItem`.
 */
export type DetectedMedia = {
  /** Stable hash of (tabId, url) — survives service worker restarts. */
  id: string;
  kind: MediaKind;
  /** Which detector found it. Network observation is primary; see architecture.md. */
  source: DetectionSource;
  /** Human-readable note on which rule matched, surfaced in the popup and logs. */
  reason: string;
  pageUrl: string;
  /** The manifest URL for hls/dash, or the media URL for progressive. */
  url: string;
  title: string | null;
  /** Best-effort page/poster artwork for a recognizable popup row. */
  thumbnailUrl?: string | null | undefined;
  contentType: string | null;
  contentLength: number | null;
  /** Epoch milliseconds. */
  detectedAt: number;
  requestContext: RequestContext;
};

export type DetectionSource = 'network' | 'dom';

/** Serialized registry shape persisted to `storage.session`. */
export type RegistrySnapshot = Record<string, DetectedMedia[]>;
