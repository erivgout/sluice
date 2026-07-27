// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
export type {
  ByteRange,
  ContentType,
  MediaItem,
  MediaKind,
  ProtectionStatus,
  RequestContext,
  Segment,
  Variant,
} from './types';

export { inspectProtection, protectionLabel } from './protection';
export type { ProtectionEvidence } from './protection';

export { resolveUrl, resolveBaseUrl } from './url';

export { parseHlsPlaylist, applyMediaPlaylist, HlsParseError } from './hls';
export type {
  HlsMasterPlaylist,
  HlsMediaPlaylist,
  HlsPlaylist,
  HlsRendition,
  HlsRenditionType,
} from './hls';

export { parseMpd, DashParseError } from './dash';
export type { DashManifest } from './dash';
