// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Detection rules — PLAN §5.2.
 *
 * Pure functions only: no `browser.*`, no `fetch`, no clock. The background
 * worker supplies the inputs and owns the side effects, so every rule in here is
 * testable in plain Node. Keep it that way.
 */
import type { MediaKind, RequestContext } from '@sluice/manifests';

export type Classification = {
  kind: MediaKind;
  /** Which rule matched. Shown in the popup; invaluable when a site misbehaves. */
  reason: string;
};

/** Response metadata a classification decision is made from. */
export type ResponseFacts = {
  url: string;
  contentType: string | null;
  contentLength: number | null;
};

/**
 * A `video/*` or `audio/*` response smaller than this is far more likely to be a
 * streaming segment or a thumbnail preview than a standalone file worth offering.
 */
export const PROGRESSIVE_MIN_BYTES = 512 * 1024;

const HLS_CONTENT_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
  'application/mpegurl',
]);

const DASH_CONTENT_TYPES = new Set(['application/dash+xml', 'video/vnd.mpeg.dash.mpd']);

/**
 * Strong standalone-file hints. These are only accepted when the response also
 * advertises a meaningful total size, so tiny fMP4 pieces do not flood the
 * popup merely because a CDN names them `.mp4`.
 */
const PROGRESSIVE_EXTENSIONS = new Set([
  '.mp4',
  '.m4v',
  '.webm',
  '.mov',
  '.mkv',
  '.avi',
  '.mp3',
  '.m4a',
  '.aac',
  '.flac',
  '.ogg',
  '.wav',
]);

/**
 * Extensions that are only ever streaming segments. `.mp4` / `.m4a` / `.aac` are
 * deliberately absent: they are ambiguous, and `isSiblingOfKnownManifest` is the
 * right tool for those.
 */
const SEGMENT_EXTENSIONS = new Set(['.ts', '.m4s', '.cmfv', '.cmfa', '.cmft']);

/**
 * Header names worth replaying on manifest and segment fetches. This includes
 * credentials plus the browser/client hints commonly used by hotlink and bot
 * checks. Cookie is deliberately excluded: the browser attaches it from its
 * cookie jar and we never persist cookie values in the media registry.
 */
export const AUTH_HEADER_PATTERN =
  /^(authorization|accept|accept-language|range|sec-fetch-(dest|mode|site|user)|sec-ch-ua(?:-.*)?|x-requested-with|x-.*token.*|x-.*auth.*|x-api-key)$/i;

/** Lowercased path of a URL, or `null` if it will not parse. */
function pathOf(url: string): string | null {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch {
    return null;
  }
}

/** Lowercased file extension including the dot, e.g. `.m3u8`. */
export function extensionOf(url: string): string | null {
  const path = pathOf(url);
  if (path === null) return null;
  const lastSlash = path.lastIndexOf('/');
  const lastDot = path.lastIndexOf('.');
  return lastDot > lastSlash ? path.slice(lastDot) : null;
}

/** Strips `; charset=…` parameters and lowercases. */
export function normalizeContentType(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.split(';')[0]?.trim().toLowerCase();
  return value ? value : null;
}

/**
 * True for URLs whose extension is unambiguously a streaming segment. These must
 * never create a registry entry, no matter what `Content-Type` says — a `.ts`
 * segment is served as `video/mp2t` and can easily clear the progressive size
 * threshold.
 */
export function isSegmentRequest(url: string): boolean {
  const extension = extensionOf(url);
  return extension !== null && SEGMENT_EXTENSIONS.has(extension);
}

/** The directory a URL lives in: origin + path up to and including the last `/`. */
function directoryOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname;
    return parsed.origin + path.slice(0, path.lastIndexOf('/') + 1);
  } catch {
    return null;
  }
}

/**
 * True when `url` sits in, or below, the directory of a manifest we already know
 * about. This is how the ambiguous extensions get filtered: an `.mp4` beside a
 * known `.mpd` is an fMP4 segment, not a standalone file.
 *
 * It is a heuristic, and it can in principle hide a genuine progressive file
 * that happens to live next to a manifest. That trade is deliberate — a missing
 * entry is a documented limitation, whereas hundreds of bogus segment entries
 * make the popup useless.
 */
export function isSiblingOfKnownManifest(
  url: string,
  knownManifestUrls: Iterable<string>,
): boolean {
  const directory = directoryOf(url);
  if (directory === null) return false;

  for (const manifestUrl of knownManifestUrls) {
    const manifestDirectory = directoryOf(manifestUrl);
    if (manifestDirectory !== null && directory.startsWith(manifestDirectory)) {
      return true;
    }
  }
  return false;
}

/**
 * Applies the PLAN §5.2 classification rules. Returns `null` when the response
 * is not a media candidate.
 *
 * URL extension is checked before `Content-Type` on purpose: plenty of CDNs
 * serve `.m3u8` as `text/plain` or `application/octet-stream`.
 */
export function classifyResponse(facts: ResponseFacts): Classification | null {
  const extension = extensionOf(facts.url);
  const contentType = normalizeContentType(facts.contentType);

  // A manifest-looking URL that actually returned an HTML page is normally a
  // login screen, redirect landing page, or anti-bot response—not playable HLS.
  if (contentType === 'text/html' && (extension === '.m3u8' || extension === '.mpd')) {
    return null;
  }

  if (extension === '.m3u8') {
    return { kind: 'hls', reason: 'URL path ends in .m3u8' };
  }
  if (extension === '.mpd') {
    return { kind: 'dash', reason: 'URL path ends in .mpd' };
  }

  if (contentType !== null && HLS_CONTENT_TYPES.has(contentType)) {
    return { kind: 'hls', reason: `Content-Type ${contentType}` };
  }
  if (contentType !== null && DASH_CONTENT_TYPES.has(contentType)) {
    return { kind: 'dash', reason: `Content-Type ${contentType}` };
  }

  const mediaType = contentType !== null && /^(video|audio)\//.test(contentType);
  const strongFileExtension = extension !== null && PROGRESSIVE_EXTENSIONS.has(extension);
  const genericType =
    contentType === null ||
    contentType === 'application/octet-stream' ||
    contentType === 'binary/octet-stream';
  const length = facts.contentLength;
  if (
    length !== null &&
    length > PROGRESSIVE_MIN_BYTES &&
    (mediaType || (strongFileExtension && genericType))
  ) {
    const signal = mediaType ? `Content-Type ${contentType}` : `file extension ${extension}`;
    return {
      kind: 'progressive',
      reason: `${signal}, ${formatBytes(length)}`,
    };
  }

  return null;
}

/**
 * The full detection decision for one response, including the segment filters.
 * `knownManifestUrls` is the set already registered for this tab.
 */
export function detect(
  facts: ResponseFacts,
  knownManifestUrls: Iterable<string> = [],
): Classification | null {
  if (isSegmentRequest(facts.url)) return null;

  const classification = classifyResponse(facts);
  if (classification === null) return null;

  // A manifest sitting beside another manifest is normal (master + media
  // playlists), so the sibling filter only applies to progressive candidates.
  if (
    classification.kind === 'progressive' &&
    isSiblingOfKnownManifest(facts.url, knownManifestUrls)
  ) {
    return null;
  }

  return classification;
}

export type HeaderPair = { name: string; value?: string | undefined };

/**
 * Captures the request context to replay on later segment fetches — PLAN §5.2.
 * Cookies are intentionally absent: the browser attaches those itself, and
 * copying them into extension-managed storage would be both redundant and a
 * needless place for credentials to sit.
 */
export function captureRequestContext(
  headers: readonly HeaderPair[],
  options: {
    tabId?: number;
    frameId?: number;
    cookieStoreId?: string | null;
    cookiePartitionKey?: RequestContext['cookiePartitionKey'];
  } = {},
): RequestContext {
  let referer: string | null = null;
  let origin: string | null = null;
  let userAgent: string | null = null;
  const extraHeaders: Record<string, string> = {};

  for (const header of headers) {
    const name = header.name.toLowerCase();
    const value = header.value;
    if (value === undefined) continue;

    switch (name) {
      case 'referer':
        referer = value;
        break;
      case 'origin':
        origin = value;
        break;
      case 'user-agent':
        userAgent = value;
        break;
      default:
        if (AUTH_HEADER_PATTERN.test(name)) {
          // Preserve the header's original casing: some origins are picky.
          extraHeaders[header.name] = value;
        }
    }
  }

  const result: RequestContext = {
    ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
    ...(options.frameId === undefined ? {} : { frameId: options.frameId }),
    referer,
    origin,
    userAgent,
    extraHeaders,
    cookieStoreId: options.cookieStoreId ?? null,
  };
  if (options.cookiePartitionKey !== undefined) {
    result.cookiePartitionKey = options.cookiePartitionKey;
  }
  return result;
}

/** Non-cryptographic FNV-1a. Used only for stable, collision-tolerant ids. */
export function stableId(...parts: (string | number)[]): string {
  let hash = 0x811c9dc5;
  for (const part of parts) {
    const text = String(part);
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    hash ^= 0x2f; // separator, so ('ab','c') and ('a','bc') differ
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Drops the fragment so `#t=10` doesn't create a second entry. */
export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * Stable identity for a detected media resource.
 *
 * Players commonly rotate these authorization values on every request. They
 * make the URL fetchable, but they do not identify a different video or
 * playlist and must not create duplicate popup cards.
 */
export function mediaIdentityUrl(url: string): string {
  try {
    const parsed = new URL(normalizeUrl(url));
    const volatile = new Set(['token', 'sessionid', 'requesttype', 'segmentpath']);
    const namesToDelete: string[] = [];
    parsed.searchParams.forEach((_value, name) => {
      if (volatile.has(name.toLowerCase())) namesToDelete.push(name);
    });
    for (const name of namesToDelete) parsed.searchParams.delete(name);
    return parsed.toString();
  } catch {
    return url;
  }
}

export function isYouTubeWatchUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '');
    return (
      (host === 'youtube.com' && parsed.pathname === '/watch' && parsed.searchParams.has('v')) ||
      host === 'youtu.be'
    );
  } catch {
    return false;
  }
}

/** Best-effort display name: the last path segment, or the host. */
export function filenameOf(url: string): string {
  try {
    const parsed = new URL(url);
    // findLast, not find: we want the trailing path segment, and a trailing
    // slash leaves an empty string at the end that has to be skipped.
    const last = parsed.pathname.split('/').findLast(Boolean);
    return last ?? parsed.host;
  } catch {
    return url;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}
