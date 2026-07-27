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
import { captureRequestContext, detect, normalizeUrl, stableId } from './detect';
import type { HeaderPair } from './detect';
import type { MediaRegistry } from './registry';
import type { DetectedMedia } from './types';

export type ObservedResponse = {
  url: string;
  requestHeaders: readonly HeaderPair[];
  responseHeaders: readonly HeaderPair[];
};

export type IngestOptions = {
  tabId: number;
  /** Epoch milliseconds; injected so tests are deterministic. */
  now: number;
  /** Used when the request carried no `Referer`. */
  pageUrlFallback?: string | null;
  cookieStoreId?: string | null;
};

/** Case-insensitive header lookup. */
export function headerValue(headers: readonly HeaderPair[], name: string): string | null {
  const wanted = name.toLowerCase();
  for (const header of headers) {
    if (header.name.toLowerCase() === wanted) return header.value ?? null;
  }
  return null;
}

/** Parses `Content-Length`, treating anything non-numeric as unknown. */
export function contentLengthOf(headers: readonly HeaderPair[]): number | null {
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
  const requestContext = captureRequestContext(observed.requestHeaders, {
    cookieStoreId: options.cookieStoreId ?? null,
  });

  return {
    id: stableId(options.tabId, url),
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
