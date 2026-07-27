// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * HLS playlist parser — PLAN §5.3, RFC 8216.
 *
 * Two playlist shapes share one entry point, because a client does not know
 * which it fetched until it looks: a *master* playlist lists variants
 * (`EXT-X-STREAM-INF`), a *media* playlist lists segments (`EXTINF`).
 *
 * Master playlists yield variants with `segments: 'lazy'` — resolving every
 * variant's media playlist up front would mean N extra fetches to show a list
 * the user will pick one item from.
 */
import { inspectProtection } from '../protection';
import type { ProtectionEvidence } from '../protection';
import type { ProtectionStatus, Segment, Variant } from '../types';
import { resolveUrl } from '../url';
import { attrBool, attrInt, attrResolution, attrString, parseAttributeList } from './attributes';
import { hasM3uHeader, lex } from './lexer';
import type { Line } from './lexer';

export type HlsRenditionType = 'AUDIO' | 'VIDEO' | 'SUBTITLES' | 'CLOSED-CAPTIONS';

/** An `EXT-X-MEDIA` alternate rendition. */
export type HlsRendition = {
  type: HlsRenditionType;
  groupId: string | null;
  name: string | null;
  language: string | null;
  /** Resolved against the playlist URL. `null` for renditions muxed into the variant. */
  uri: string | null;
  isDefault: boolean;
  autoselect: boolean;
  channels: number | null;
};

export type HlsMasterPlaylist = {
  kind: 'master';
  variants: Variant[];
  renditions: HlsRendition[];
  /** EXT-X-STREAM-INF variant id -> its declared AUDIO group id. */
  audioGroupByVariantId: Record<string, string>;
  protection: ProtectionStatus;
  warnings: string[];
};

export type HlsMediaPlaylist = {
  kind: 'media';
  /** No `EXT-X-ENDLIST` means a live stream, which v1 does not support. */
  live: boolean;
  targetDurationSec: number | null;
  mediaSequence: number;
  totalDurationSec: number;
  segments: Segment[];
  /** `EXT-X-MAP`, needed to make fMP4 segments playable. */
  initSegment: Segment | null;
  discontinuities: number;
  protection: ProtectionStatus;
  warnings: string[];
};

export type HlsPlaylist = HlsMasterPlaylist | HlsMediaPlaylist;

export class HlsParseError extends Error {
  override readonly name = 'HlsParseError';
}

/**
 * Parses a playlist. `playlistUrl` is the URL the text was fetched from; every
 * relative URI resolves against it (PLAN §5.3), never against the page URL.
 */
export function parseHlsPlaylist(text: string, playlistUrl: string): HlsPlaylist {
  const lines = lex(text);
  if (!hasM3uHeader(lines)) {
    throw new HlsParseError('Not an HLS playlist: the first line is not #EXTM3U.');
  }

  return lines.some((line) => line.kind === 'tag' && line.name === 'EXT-X-STREAM-INF')
    ? parseMaster(lines, playlistUrl)
    : parseMedia(lines, playlistUrl);
}

// --- Master ----------------------------------------------------------------

function parseMaster(lines: readonly Line[], playlistUrl: string): HlsMasterPlaylist {
  const variants: Variant[] = [];
  const renditions: HlsRendition[] = [];
  const evidence: ProtectionEvidence[] = [];
  const warnings: string[] = [];

  /** Attributes of the EXT-X-STREAM-INF awaiting its URI line. */
  let pendingStreamInf: ReturnType<typeof parseAttributeList> | null = null;
  /** Variant id -> the AUDIO group it named, resolved after all lines are read. */
  const audioGroupOf = new Map<string, string>();

  for (const line of lines) {
    if (line.kind === 'comment') continue;

    if (line.kind === 'tag') {
      switch (line.name) {
        case 'EXT-X-STREAM-INF':
          pendingStreamInf = parseAttributeList(line.value ?? '');
          break;

        case 'EXT-X-MEDIA': {
          const rendition = toRendition(parseAttributeList(line.value ?? ''), playlistUrl);
          if (rendition) renditions.push(rendition);
          break;
        }

        case 'EXT-X-SESSION-KEY':
          evidence.push(keyEvidence('EXT-X-SESSION-KEY', line.value ?? ''));
          break;

        case 'EXT-X-KEY':
          // Unusual in a master playlist, but if it appears it still counts.
          evidence.push(keyEvidence('EXT-X-KEY', line.value ?? ''));
          break;

        case 'EXT-X-I-FRAME-STREAM-INF':
          // Trick-play only; never a download target.
          break;

        default:
          break;
      }
      continue;
    }

    // A URI line completes the pending EXT-X-STREAM-INF.
    if (pendingStreamInf !== null) {
      const { variant, audioGroup } = toVariant(
        pendingStreamInf,
        resolveUrl(line.value, playlistUrl),
        variants.length,
      );
      if (audioGroup !== null) audioGroupOf.set(variant.id, audioGroup);
      variants.push(variant);
      pendingStreamInf = null;
    }
  }

  if (pendingStreamInf !== null) {
    warnings.push('The last EXT-X-STREAM-INF has no URI line and was ignored.');
  }
  if (variants.length === 0) {
    warnings.push('The master playlist declared no usable variants.');
  }

  // A variant naming an AUDIO group whose renditions carry their own URI is
  // video-only: its audio is a separate download that has to be muxed back in.
  for (const [index, variant] of variants.entries()) {
    const groupId = audioGroupOf.get(variant.id);
    if (groupId === undefined) continue;

    const groupHasSeparateAudio = renditions.some(
      (rendition) =>
        rendition.type === 'AUDIO' && rendition.groupId === groupId && rendition.uri !== null,
    );
    if (groupHasSeparateAudio) variants[index] = { ...variant, contentType: 'video' };
  }

  return {
    kind: 'master',
    variants,
    renditions,
    audioGroupByVariantId: Object.fromEntries(audioGroupOf),
    protection: inspectProtection(evidence),
    warnings,
  };
}

function toVariant(
  attributes: ReturnType<typeof parseAttributeList>,
  url: string,
  index: number,
): { variant: Variant; audioGroup: string | null } {
  const resolution = attrResolution(attributes, 'RESOLUTION');
  const bandwidth = attrInt(attributes, 'BANDWIDTH') ?? attrInt(attributes, 'AVERAGE-BANDWIDTH');

  return {
    variant: {
      id: `v${index}`,
      url,
      // Narrowed to 'video' by the caller when the AUDIO group is separate.
      contentType: 'muxed',
      codec: attrString(attributes, 'CODECS'),
      width: resolution?.width ?? null,
      height: resolution?.height ?? null,
      bandwidth,
      durationSec: null,
      estimatedBytes: null,
      // Resolved on demand — see the module comment.
      segments: 'lazy',
      initSegment: null,
    },
    audioGroup: attrString(attributes, 'AUDIO'),
  };
}

function toRendition(
  attributes: ReturnType<typeof parseAttributeList>,
  playlistUrl: string,
): HlsRendition | null {
  const rawType = attrString(attributes, 'TYPE')?.toUpperCase();
  if (
    rawType !== 'AUDIO' &&
    rawType !== 'VIDEO' &&
    rawType !== 'SUBTITLES' &&
    rawType !== 'CLOSED-CAPTIONS'
  ) {
    return null;
  }

  const uri = attrString(attributes, 'URI');
  return {
    type: rawType,
    groupId: attrString(attributes, 'GROUP-ID'),
    name: attrString(attributes, 'NAME'),
    language: attrString(attributes, 'LANGUAGE'),
    uri: uri === null ? null : resolveUrl(uri, playlistUrl),
    isDefault: attrBool(attributes, 'DEFAULT') ?? false,
    autoselect: attrBool(attributes, 'AUTOSELECT') ?? false,
    channels: attrInt(attributes, 'CHANNELS'),
  };
}

// --- Media -----------------------------------------------------------------

function parseMedia(lines: readonly Line[], playlistUrl: string): HlsMediaPlaylist {
  const segments: Segment[] = [];
  const evidence: ProtectionEvidence[] = [];
  const warnings: string[] = [];

  let targetDurationSec: number | null = null;
  let mediaSequence = 0;
  let endList = false;
  let discontinuities = 0;
  let initSegment: Segment | null = null;

  /** EXTINF duration waiting for its URI line. */
  let pendingDuration: number | null = null;
  /** EXT-X-BYTERANGE waiting for its URI line. */
  let pendingByteRange: { length: number; offset: number | null } | null = null;
  /**
   * RFC 8216 §4.3.2.2: a byte range with no offset continues from the end of the
   * previous sub-range *of the same resource*, so this is keyed by URL.
   */
  const byteRangeCursor = new Map<string, number>();

  for (const line of lines) {
    if (line.kind === 'comment') continue;

    if (line.kind === 'tag') {
      switch (line.name) {
        case 'EXTINF': {
          // `#EXTINF:4.5,optional title`
          const duration = Number.parseFloat((line.value ?? '').split(',')[0] ?? '');
          pendingDuration = Number.isFinite(duration) ? duration : null;
          break;
        }

        case 'EXT-X-TARGETDURATION':
          targetDurationSec = Number.parseFloat(line.value ?? '') || null;
          break;

        case 'EXT-X-MEDIA-SEQUENCE':
          mediaSequence = Number.parseInt(line.value ?? '', 10) || 0;
          break;

        case 'EXT-X-BYTERANGE':
          pendingByteRange = parseByteRange(line.value ?? '');
          break;

        case 'EXT-X-MAP': {
          const attributes = parseAttributeList(line.value ?? '');
          const uri = attrString(attributes, 'URI');
          if (uri === null) {
            warnings.push(`EXT-X-MAP on line ${line.lineNumber} has no URI and was ignored.`);
            break;
          }
          const mapUrl = resolveUrl(uri, playlistUrl);
          const range = parseByteRange(attrString(attributes, 'BYTERANGE') ?? '');
          initSegment = {
            url: mapUrl,
            byteRange: range === null ? null : { offset: range.offset ?? 0, length: range.length },
            durationSec: null,
            sequence: -1,
          };
          break;
        }

        case 'EXT-X-DISCONTINUITY':
          discontinuities++;
          break;

        case 'EXT-X-ENDLIST':
          endList = true;
          break;

        case 'EXT-X-KEY':
          evidence.push(keyEvidence('EXT-X-KEY', line.value ?? ''));
          break;

        case 'EXT-X-SESSION-KEY':
          evidence.push(keyEvidence('EXT-X-SESSION-KEY', line.value ?? ''));
          break;

        default:
          break;
      }
      continue;
    }

    // URI line: closes off the pending EXTINF / EXT-X-BYTERANGE.
    const url = resolveUrl(line.value, playlistUrl);
    let byteRange: Segment['byteRange'] = null;

    if (pendingByteRange !== null) {
      const offset = pendingByteRange.offset ?? byteRangeCursor.get(url) ?? 0;
      byteRange = { offset, length: pendingByteRange.length };
      byteRangeCursor.set(url, offset + pendingByteRange.length);
      pendingByteRange = null;
    }

    segments.push({
      url,
      byteRange,
      durationSec: pendingDuration,
      sequence: mediaSequence + segments.length,
    });
    pendingDuration = null;
  }

  if (!endList) {
    warnings.push('No EXT-X-ENDLIST: this is a live stream, which sluice does not support in v1.');
  }
  if (segments.length === 0) {
    warnings.push('The media playlist contained no segments.');
  }

  const totalDurationSec = segments.reduce((sum, segment) => sum + (segment.durationSec ?? 0), 0);

  return {
    kind: 'media',
    live: !endList,
    targetDurationSec,
    mediaSequence,
    totalDurationSec,
    segments,
    initSegment,
    discontinuities,
    protection: inspectProtection(evidence),
    warnings,
  };
}

/** `<length>[@<offset>]`, with the offset optional. */
function parseByteRange(value: string): { length: number; offset: number | null } | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;

  const [rawLength, rawOffset] = trimmed.split('@');
  const length = Number.parseInt(rawLength ?? '', 10);
  if (!Number.isFinite(length)) return null;

  if (rawOffset === undefined) return { length, offset: null };
  const offset = Number.parseInt(rawOffset, 10);
  return { length, offset: Number.isFinite(offset) ? offset : null };
}

function keyEvidence(tag: 'EXT-X-KEY' | 'EXT-X-SESSION-KEY', value: string): ProtectionEvidence {
  const attributes = parseAttributeList(value);
  return {
    source: 'hls-key',
    tag,
    method: attrString(attributes, 'METHOD'),
    keyFormat: attrString(attributes, 'KEYFORMAT'),
  };
}

/**
 * Folds a resolved media playlist into the variant it belongs to, so a lazily
 * listed variant becomes downloadable.
 */
export function applyMediaPlaylist(variant: Variant, playlist: HlsMediaPlaylist): Variant {
  return {
    ...variant,
    durationSec: playlist.totalDurationSec || null,
    segments: playlist.segments,
    initSegment: playlist.initSegment,
    estimatedBytes:
      variant.bandwidth !== null && playlist.totalDurationSec > 0
        ? Math.round((variant.bandwidth / 8) * playlist.totalDurationSec)
        : null,
  };
}
