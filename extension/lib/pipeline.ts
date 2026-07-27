// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The detection pipeline: one observed HTTP response in, a registry decision out.
 *
 * This is deliberately separate from the background entrypoint. The entrypoint's
 * job is to bind browser events to this function; this function's job is to
 * decide. Splitting them is what lets the M1 acceptance criteria be proven
 * against real traffic in a test instead of by clicking around a browser.
 */
import { captureRequestContext, detect, mediaIdentityUrl, normalizeUrl, stableId } from './detect';
import type { HeaderPair } from './detect';
import type { MediaRegistry } from './registry';
import type { DetectedMedia } from './types';
import type { RequestContext } from '@sluice/manifests';

export type ObservedResponse = {
  url: string;
  requestHeaders: readonly HeaderPair[];
  responseHeaders: readonly HeaderPair[];
};

export type IngestOptions = {
  tabId: number;
  frameId?: number;
  /** Epoch milliseconds; injected so tests are deterministic. */
  now: number;
  /** Used when the request carried no `Referer`. */
  pageUrlFallback?: string | null;
  cookieStoreId?: string | null;
  cookiePartitionKey?: RequestContext['cookiePartitionKey'];
};

/** Case-insensitive header lookup. */
export function headerValue(headers: readonly HeaderPair[], name: string): string | null {
  const wanted = name.toLowerCase();
  for (const header of headers) {
    if (header.name.toLowerCase() === wanted) return header.value ?? null;
  }
  return null;
}

/**
 * Parses the full resource size from `Content-Range`.
 *
 * A player commonly asks for a tiny prefix first (`bytes=0-65535`). In that
 * response Content-Length is only 64 KiB, while Content-Range carries the real
 * multi-gigabyte file size after the slash.
 */
export function contentRangeTotalOf(headers: readonly HeaderPair[]): number | null {
  const raw = headerValue(headers, 'content-range');
  if (raw === null) return null;
  const match = /^bytes\s+(?:\d+-\d+|\*)\/(\d+|\*)$/i.exec(raw.trim());
  if (!match || match[1] === '*') return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parses the total resource size, treating anything non-numeric as unknown. */
export function contentLengthOf(headers: readonly HeaderPair[]): number | null {
  const rangeTotal = contentRangeTotalOf(headers);
  if (rangeTotal !== null) return rangeTotal;

  const raw = headerValue(headers, 'content-length');
  if (raw === null) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Decides whether an observed response is media worth registering, and builds
 * the entry if so. Returns `null` when the response is not a candidate — which
 * is the overwhelmingly common case, since this sees every request.
 */
export function toDetectedMedia(
  observed: ObservedResponse,
  knownManifestUrls: Iterable<string>,
  options: IngestOptions,
): DetectedMedia | null {
  const contentType = headerValue(observed.responseHeaders, 'content-type');
  const contentLength = contentLengthOf(observed.responseHeaders);

  const classification = detect(
    { url: observed.url, contentType, contentLength },
    knownManifestUrls,
  );
  if (classification === null) return null;

  const url = normalizeUrl(observed.url);
  const capturedContext = captureRequestContext(observed.requestHeaders, {
    tabId: options.tabId,
    ...(options.frameId === undefined ? {} : { frameId: options.frameId }),
    cookieStoreId: options.cookieStoreId ?? null,
    cookiePartitionKey: options.cookiePartitionKey,
  });
  const fallbackPageUrl = options.pageUrlFallback ?? null;
  const requestContext = {
    ...capturedContext,
    referer: capturedContext.referer ?? fallbackPageUrl,
    // Origin is not interchangeable with the page's origin. Browsers commonly
    // omit it on GET requests, and some CDNs reject a request when an Origin is
    // added that the player did not send. Replay only what was observed.
    origin: capturedContext.origin,
  };

  return {
    id: stableId(options.tabId, mediaIdentityUrl(url)),
    kind: classification.kind,
    source: 'network',
    reason: classification.reason,
    pageUrl: requestContext.referer ?? options.pageUrlFallback ?? '',
    url,
    title: null,
    contentType,
    contentLength,
    detectedAt: options.now,
    requestContext,
  };
}

/**
 * Runs one observed response through detection and into the registry.
 * Returns the entry when it was newly added, `null` otherwise — so the caller
 * knows exactly when the badge needs updating.
 */
export function ingest(
  observed: ObservedResponse,
  registry: MediaRegistry,
  options: IngestOptions,
): DetectedMedia | null {
  const item = toDetectedMedia(observed, registry.manifestUrls(options.tabId), options);
  if (item === null) return null;

  const { added, item: stored } = registry.add(options.tabId, item);
  return added ? stored : null;
}
