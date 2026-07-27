// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Background worker: network observation, the media registry, and the badge.
 *
 * Network traffic is the primary detector — see docs/architecture.md. Modern
 * players hand the `<video>` element a `blob:` URL backed by Media Source
 * Extensions, so there is no file URL in the DOM to find.
 *
 * The decision logic lives in `lib/pipeline.ts`; this file only binds browser
 * events to it and owns the side effects (storage, badge). Firefox MV3 runs this
 * as a non-persistent event page rather than a service worker, so nothing here
 * may assume `ServiceWorkerGlobalScope`.
 */
import {
  captureRequestContext,
  detect,
  isSegmentRequest,
  isYouTubeWatchUrl,
  mediaIdentityUrl,
  normalizeUrl,
  stableId,
} from '@/lib/detect';
import type { HeaderPair } from '@/lib/detect';
import { ingest } from '@/lib/pipeline';
import { MediaRegistry } from '@/lib/registry';
import { ResolveError, resolveDownloadVariants, resolveMedia } from '@/lib/resolve';
import type { ResolvedItem } from '@/lib/resolve';
import { JobManager, jobFor } from '@/lib/jobs';
import { shapeOf } from '@/lib/deliver';
import { chooseStrategy } from '@/lib/finalize';
import { probeHost } from '@/lib/native';
import { loadSettings } from '@/lib/settings';
import { fetchWithRequestContext, setTransientCookieHeaderLookup } from '@/lib/http';
import { childPlaylistUrls } from '@/lib/hls-group';
import { findCapturedManifest, manifestCacheKey } from '@/lib/manifest-cache';
import type { FrameFetchRequest, FrameFetchResponse, Request, Response } from '@/lib/messages';
import type { RegistrySnapshot } from '@/lib/types';
import { MemorySegmentStore, OpfsSegmentStore } from '@sluice/engine';
import type { SegmentStore } from '@sluice/engine';
import type { RequestContext } from '@sluice/manifests';

const SNAPSHOT_KEY = 'registry-snapshot';
const BADGE_COLOR = '#14b2cd';
const MAX_CAPTURED_MANIFESTS = 128;
const MAX_CAPTURED_MANIFEST_CHARS = 5 * 1024 * 1024;
const capturedManifests = new Map<string, string>();
const MAX_SEGMENT_REQUEST_CONTEXTS = 128;
const segmentRequestContexts = new Map<string, RequestContext>();
const segmentCookieHeaders = new Map<string, string>();
setTransientCookieHeaderLookup((url, context) =>
  context.tabId === undefined
    ? null
    : (segmentCookieHeaders.get(segmentRequestContextKey(context.tabId, url)) ?? null),
);

/**
 * `onBeforeSendHeaders` and `onHeadersReceived` are separate events, so request
 * headers have to be parked until the response arrives. Requests that never
 * produce a response (aborted, blocked, prefetch-cancelled) would otherwise leak
 * for the lifetime of the worker, so the map is bounded as well as cleaned up.
 */
const MAX_PENDING_REQUESTS = 512;

export default defineBackground(() => {
  console.info('[sluice] background starting');
  let registry = new MediaRegistry();
  const pendingHeaders = new Map<string, HeaderPair[]>();
  const pageMetadata = new Map<
    number,
    {
      title: string | null;
      thumbnailUrl: string | null;
      userAgent: string | null;
      isTopFrame: boolean;
    }
  >();
  /**
   * Parsed manifests, keyed by detected-item id. Reopening the popup should not
   * refetch, and a master playlist's variants do not change under us. Cleared
   * with the tab, so it cannot outlive the page it describes.
   */
  const resolvedCache = new Map<string, ResolvedItem>();
  /** Child media playlists already represented by a parent HLS master card. */
  const childManifestIdentities = new Map<number, Set<string>>();

  /**
   * OPFS where available. The memory fallback keeps the extension functional in
   * a context without OPFS rather than failing at download time, and says so —
   * it simply cannot hold a large download.
   */
  const segmentStore: SegmentStore = OpfsSegmentStore.isAvailable()
    ? new OpfsSegmentStore()
    : new MemorySegmentStore();
  if (!OpfsSegmentStore.isAvailable()) {
    console.warn('[sluice] OPFS is unavailable; segments will be staged in memory');
  }

  const jobs = new JobManager(segmentStore);

  /**
   * The worker can be evicted at any time, so the registry is mirrored into
   * `storage.session` — cleared when the browser closes, which is exactly the
   * lifetime per-tab detection state should have.
   */
  const restored = restoreRegistry().then((value) => {
    registry = value;
    return value;
  });

  async function restoreRegistry(): Promise<MediaRegistry> {
    try {
      const stored = await browser.storage.session.get(SNAPSHOT_KEY);
      const value = MediaRegistry.fromSnapshot(
        stored[SNAPSHOT_KEY] as RegistrySnapshot | undefined,
      );
      // Tabs can close while the worker is asleep; drop their entries.
      const tabs = await browser.tabs.query({});
      value.retainTabs(
        tabs.map((tab) => tab.id).filter((id): id is number => typeof id === 'number'),
      );
      return value;
    } catch (error) {
      console.warn('[sluice] could not restore the registry', error);
      return new MediaRegistry();
    }
  }

  async function persist(): Promise<void> {
    try {
      await browser.storage.session.set({ [SNAPSHOT_KEY]: registry.toSnapshot() });
    } catch (error) {
      console.warn('[sluice] could not persist the registry', error);
    }
  }

  async function updateBadge(tabId: number): Promise<void> {
    const count = registry.count(tabId);
    try {
      await browser.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' });
    } catch {
      // The tab can vanish between detection and this call; nothing to do.
    }
  }

  async function afterChange(tabId: number): Promise<void> {
    await Promise.all([persist(), updateBadge(tabId)]);
  }

  /**
   * Drops a tab's registry entries and any manifests parsed for them. Clearing
   * the cache matters: ids are a hash of (tabId, url), so a tab that navigates
   * back to the same page would otherwise be handed a stale parse.
   */
  function forgetTab(tabId: number): void {
    for (const item of registry.list(tabId)) resolvedCache.delete(item.id);
    registry.clearTab(tabId);
    pageMetadata.delete(tabId);
    for (const key of capturedManifests.keys()) {
      if (key.startsWith(`${tabId}:`)) capturedManifests.delete(key);
    }
    for (const key of segmentRequestContexts.keys()) {
      if (key.startsWith(`${tabId}:`)) segmentRequestContexts.delete(key);
    }
    for (const key of segmentCookieHeaders.keys()) {
      if (key.startsWith(`${tabId}:`)) segmentCookieHeaders.delete(key);
    }
    childManifestIdentities.delete(tabId);
  }

  function rememberChildManifestUrls(
    tabId: number,
    parentUrl: string,
    urls: Iterable<string>,
  ): boolean {
    let children = childManifestIdentities.get(tabId);
    if (!children) {
      children = new Set();
      childManifestIdentities.set(tabId, children);
    }
    const parentIdentity = mediaIdentityUrl(parentUrl);
    for (const url of urls) {
      const identity = mediaIdentityUrl(url);
      if (identity !== parentIdentity) children.add(identity);
    }

    const removed = registry.removeWhere(
      tabId,
      (item) =>
        item.kind === 'hls' &&
        mediaIdentityUrl(item.url) !== parentIdentity &&
        children.has(mediaIdentityUrl(item.url)),
    );
    for (const item of removed) resolvedCache.delete(item.id);
    return removed.length > 0;
  }

  function rememberChildrenFromManifest(tabId: number, url: string, text: string): boolean {
    try {
      const children = childPlaylistUrls(text, url);
      return children.length > 0 && rememberChildManifestUrls(tabId, url, children);
    } catch {
      return false;
    }
  }

  function rememberChildrenFromResolved(tabId: number, item: ResolvedItem): boolean {
    if (item.kind !== 'hls') return false;
    return rememberChildManifestUrls(
      tabId,
      item.manifestUrl,
      item.variants.flatMap((variant) => (variant.url === null ? [] : [variant.url])),
    );
  }

  /**
   * Network events can report a child playlist before the MAIN-world observer
   * has forwarded its master body. Resolve the HLS candidates when the popup
   * asks for its list, then return only the user-facing roots.
   */
  async function collapseHlsChildren(tabId: number): Promise<boolean> {
    let changed = false;
    const candidates = registry.list(tabId).filter((item) => item.kind === 'hls');
    for (const candidate of candidates) {
      if (!registry.list(tabId).some((item) => item.id === candidate.id)) continue;
      try {
        const text = await fetchManifest(candidate.url, candidate.requestContext);
        changed = rememberChildrenFromManifest(tabId, candidate.url, text) || changed;
      } catch {
        // A standalone or expired child remains usable as its own card. A
        // later successful master resolution can still group it.
      }
    }
    return changed;
  }

  async function enrichDetectedMedia(tabId: number): Promise<void> {
    let metadata = pageMetadata.get(tabId);
    if (!metadata) {
      try {
        const tab = await browser.tabs.get(tabId);
        metadata = {
          title: tab.title?.trim() || null,
          thumbnailUrl: null,
          userAgent: null,
          isTopFrame: true,
        };
      } catch {
        return;
      }
    }
    registry.enrichTab(tabId, metadata, { preferTitle: metadata.isTopFrame });
  }

  browser.action.setBadgeBackgroundColor({ color: BADGE_COLOR });

  /**
   * Downloads outlive the worker, so anything left mid-flight when it was
   * evicted is picked back up here. `restore` re-reads real progress from the
   * segment store, so a resume costs only the segments that were in flight.
   */
  const jobsReady = jobs.restore().then(async () => {
    const resumed = await jobs.resumeInterrupted();
    if (resumed.length > 0) console.info(`[sluice] resumed ${resumed.length} interrupted job(s)`);
  });

  // --- Detection -----------------------------------------------------------

  /**
   * Chrome strips `Referer`, `Origin` and `Cookie` from what a webRequest
   * listener sees unless it opts in with `extraHeaders`. Without this the
   * request context captured at detection time is missing exactly the headers
   * PLAN §5.2 calls the most common cause of "detection works, download fails".
   *
   * Firefox has no such concept and throws if the value is passed, so it is
   * feature-detected off the enum Chrome exposes rather than branched on
   * browser name.
   */
  const supportsExtraHeaders =
    browser.webRequest.OnBeforeSendHeadersOptions?.EXTRA_HEADERS !== undefined;

  const requestSpec: ('requestHeaders' | 'extraHeaders')[] = supportsExtraHeaders
    ? ['requestHeaders', 'extraHeaders']
    : ['requestHeaders'];
  const responseSpec: ('responseHeaders' | 'extraHeaders')[] = supportsExtraHeaders
    ? ['responseHeaders', 'extraHeaders']
    : ['responseHeaders'];

  browser.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      if (details.tabId < 0) return;
      if (pendingHeaders.size >= MAX_PENDING_REQUESTS) {
        const oldest = pendingHeaders.keys().next();
        if (!oldest.done) pendingHeaders.delete(oldest.value);
      }
      pendingHeaders.set(details.requestId, details.requestHeaders ?? []);
    },
    { urls: ['<all_urls>'] },
    requestSpec,
  );

  browser.webRequest.onHeadersReceived.addListener(
    (details) => {
      const requestHeaders = pendingHeaders.get(details.requestId) ?? [];
      pendingHeaders.delete(details.requestId);

      // tabId is -1 for requests with no tab (other extensions, prefetch).
      if (details.tabId < 0) return;

      void restored.then(async () => {
        const cookieContext = await cookieContextFor(details.tabId, details.frameId);
        if (
          details.statusCode >= 200 &&
          details.statusCode < 300 &&
          isSegmentRequest(details.url)
        ) {
          const fallbackPageUrl = firefoxDocumentUrl(details) ?? details.initiator ?? null;
          const captured = captureRequestContext(requestHeaders, {
            tabId: details.tabId,
            frameId: details.frameId,
            cookieStoreId: cookieContext.cookieStoreId,
            cookiePartitionKey: cookieContext.cookiePartitionKey,
          });
          const context: RequestContext = {
            ...captured,
            referer: captured.referer ?? fallbackPageUrl,
            // Absence is meaningful: do not add Origin to a request that did
            // not originally carry it.
            origin: captured.origin,
          };
          if (segmentRequestContexts.size >= MAX_SEGMENT_REQUEST_CONTEXTS) {
            const oldest = segmentRequestContexts.keys().next();
            if (!oldest.done) segmentRequestContexts.delete(oldest.value);
          }
          segmentRequestContexts.set(segmentRequestContextKey(details.tabId, details.url), context);
          const cookie = requestHeaders.find(
            (header) => header.name.toLowerCase() === 'cookie',
          )?.value;
          if (cookie) {
            segmentCookieHeaders.set(segmentRequestContextKey(details.tabId, details.url), cookie);
          }
        }
        if (childManifestIdentities.get(details.tabId)?.has(mediaIdentityUrl(details.url))) {
          return;
        }
        const added = ingest(
          {
            url: details.url,
            requestHeaders,
            responseHeaders: details.responseHeaders ?? [],
          },
          registry,
          {
            tabId: details.tabId,
            frameId: details.frameId,
            now: Date.now(),
            pageUrlFallback: firefoxDocumentUrl(details) ?? details.initiator ?? null,
            cookieStoreId: cookieContext.cookieStoreId,
            cookiePartitionKey: cookieContext.cookiePartitionKey,
          },
        );
        if (added) {
          await enrichDetectedMedia(details.tabId);
          await afterChange(details.tabId);
        }
      });
    },
    { urls: ['<all_urls>'] },
    responseSpec,
  );

  // Requests that never reach onHeadersReceived must not strand their headers.
  const forgetHeaders = (details: { requestId: string }) => {
    pendingHeaders.delete(details.requestId);
  };
  browser.webRequest.onErrorOccurred.addListener(forgetHeaders, { urls: ['<all_urls>'] });
  browser.webRequest.onCompleted.addListener(forgetHeaders, { urls: ['<all_urls>'] });

  // --- Per-tab lifecycle ---------------------------------------------------

  /**
   * A main-frame request means the tab is navigating: whatever we detected
   * belongs to the page being left. Using webRequest rather than webNavigation
   * keeps the permission set smaller, and it fires before any of the new page's
   * media requests.
   */
  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (details.tabId < 0) return;
      void restored.then(async () => {
        forgetTab(details.tabId);
        await afterChange(details.tabId);
      });
    },
    { urls: ['<all_urls>'], types: ['main_frame'] },
  );

  browser.tabs.onRemoved.addListener((tabId) => {
    void restored.then(async () => {
      forgetTab(tabId);
      await persist();
    });
  });

  // --- Messaging -----------------------------------------------------------

  /**
   * Handles one request, or returns undefined when the message is not ours.
   *
   * Kept separate from the listener because the listener has to deal with
   * Chrome's callback protocol, and mixing the two made it easy to get wrong —
   * see the listener's comment.
   */
  function handleMessage(
    message: Request,
    sender: Parameters<Parameters<typeof browser.runtime.onMessage.addListener>[0]>[1],
  ): Promise<Response> | undefined {
    switch (message.type) {
      case 'list-media':
        return restored.then(async () => {
          if (await collapseHlsChildren(message.tabId)) await afterChange(message.tabId);
          return {
            type: 'media-list' as const,
            items: registry.list(message.tabId),
          };
        });

      case 'resolve-media':
        return restored.then(async (): Promise<Response> => {
          const cached = resolvedCache.get(message.id);
          if (cached) return { type: 'media-resolved', item: cached };

          const detected = registry.list(message.tabId).find((item) => item.id === message.id);
          if (!detected) return { type: 'error', message: 'That media is no longer detected.' };

          try {
            const item = await resolveMedia(detected, fetchManifest);
            resolvedCache.set(message.id, item);
            if (rememberChildrenFromResolved(message.tabId, item)) {
              await afterChange(message.tabId);
            }
            return { type: 'media-resolved', item };
          } catch (error) {
            return {
              type: 'error',
              message:
                error instanceof ResolveError
                  ? error.message
                  : `Could not read the manifest: ${String(error)}`,
            };
          }
        });

      case 'start-download':
        return Promise.all([restored, jobsReady]).then(async (): Promise<Response> => {
          const item = resolvedCache.get(message.id);
          if (!item) return { type: 'error', message: 'Open the item before downloading it.' };
          if (item.protection.protected) {
            return { type: 'error', message: 'Protected content cannot be downloaded.' };
          }

          const chosen = item.variants.find((variant) => variant.id === message.variantId);
          if (!chosen) return { type: 'error', message: 'That variant is no longer available.' };

          try {
            // An HLS master variant is 'lazy' until now; this is the second
            // fetch of the two-stage flow in PLAN §5.3.
            const requiredVariants = await resolveDownloadVariants(item, chosen, fetchManifest);
            const resolved = requiredVariants[0]!;
            const requiredById = new Map(
              requiredVariants.map((variant) => [variant.id, variant] as const),
            );
            const withSegments: ResolvedItem = {
              ...item,
              variants: item.variants.map((variant) => requiredById.get(variant.id) ?? variant),
            };
            resolvedCache.set(message.id, withSegments);

            const settings = await loadSettings();
            const pendingJob = jobFor(
              {
                ...withSegments,
                requestContext:
                  requestContextForVariant(message.tabId, resolved) ?? withSegments.requestContext,
              },
              resolved,
              Date.now(),
              settings,
            );
            if (
              !pendingJob.directDownload &&
              settings.warnWithoutHost &&
              !message.confirmedWithoutHost
            ) {
              const host = await probeHost();
              const hostUsable = host.available && host.ffmpeg.found;
              const strategy = chooseStrategy(shapeOf(pendingJob), hostUsable);
              if (strategy.kind === 'needs-host') {
                return {
                  type: 'download-warning',
                  message: `${strategy.reason} The segments can still be downloaded now and delivered after the companion app is ready.`,
                };
              }
            }

            const job = pendingJob.directDownload
              ? await jobs.startDirect(pendingJob)
              : pendingJob.externalDownload
                ? await jobs.startExternal(pendingJob)
                : await jobs.start(pendingJob, {
                    concurrency: settings.concurrency,
                  });
            return { type: 'job-started', job };
          } catch (error) {
            return {
              type: 'error',
              message: error instanceof Error ? error.message : String(error),
            };
          }
        });

      case 'list-jobs':
        return jobsReady.then(() => ({ type: 'job-list' as const, jobs: jobs.list() }));

      case 'cancel-job':
        return jobsReady.then(async (): Promise<Response> => {
          await jobs.cancel(message.jobId);
          return { type: 'job-list', jobs: jobs.list() };
        });

      case 'resume-job':
        return jobsReady.then(async (): Promise<Response> => {
          await jobs.resume(message.jobId);
          return { type: 'job-list', jobs: jobs.list() };
        });

      case 'remove-job':
        return jobsReady.then(async (): Promise<Response> => {
          await jobs.remove(message.jobId);
          return { type: 'job-list', jobs: jobs.list() };
        });

      case 'retry-delivery':
        return jobsReady.then(async (): Promise<Response> => {
          await jobs.retryDelivery(message.jobId);
          return { type: 'job-list', jobs: jobs.list() };
        });

      case 'open-folder':
        return jobsReady.then((): Response => {
          const job = jobs.get(message.jobId);
          const delivery = job?.delivery;
          if (delivery?.kind === 'muxed') {
            // showDefaultFolder is the only reveal that works for a file the
            // host wrote, since the browser has no download entry for it.
            browser.downloads.showDefaultFolder();
            return { type: 'ack' };
          }
          if (delivery?.kind === 'saved') {
            browser.downloads.show(delivery.downloadId);
            return { type: 'ack' };
          }
          return { type: 'error', message: 'There is no saved file for that job yet.' };
        });

      case 'host-status':
        return probeHost().then((status): Response => ({ type: 'host-status', status }));

      case 'page-metadata': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number') {
          return Promise.resolve({ type: 'error', message: 'no tab for sender' });
        }
        return restored.then(async () => {
          let youtubeAdded = false;
          if (message.isTopFrame && isYouTubeWatchUrl(message.pageUrl)) {
            const url = normalizeUrl(message.pageUrl);
            const previous = registry
              .list(tabId)
              .find((item) => item.kind === 'youtube' && item.url !== url);
            if (previous) {
              for (const item of registry.list(tabId)) resolvedCache.delete(item.id);
              registry.clearTab(tabId);
            }
            youtubeAdded = registry.add(tabId, {
              id: stableId(tabId, url),
              kind: 'youtube',
              source: 'dom',
              reason: 'YouTube watch page',
              pageUrl: url,
              url,
              title: message.title,
              thumbnailUrl: message.thumbnailUrl,
              contentType: null,
              contentLength: null,
              detectedAt: Date.now(),
              requestContext: {
                referer: url,
                origin: null,
                userAgent: message.userAgent,
                extraHeaders: {},
                cookieStoreId: null,
              },
            }).added;
          }

          const existing = pageMetadata.get(tabId);
          const incoming = {
            title: message.title,
            thumbnailUrl: message.thumbnailUrl,
            userAgent: message.userAgent,
            isTopFrame: message.isTopFrame,
          };
          const merged =
            message.isTopFrame || !existing
              ? {
                  title: incoming.title ?? existing?.title ?? null,
                  thumbnailUrl: incoming.thumbnailUrl ?? existing?.thumbnailUrl ?? null,
                  userAgent: incoming.userAgent ?? existing?.userAgent ?? null,
                  isTopFrame: message.isTopFrame || (existing?.isTopFrame ?? false),
                }
              : existing.isTopFrame
                ? {
                    ...existing,
                    thumbnailUrl: existing.thumbnailUrl ?? incoming.thumbnailUrl,
                    userAgent: existing.userAgent ?? incoming.userAgent,
                  }
                : {
                    title: existing.title ?? incoming.title,
                    thumbnailUrl: existing.thumbnailUrl ?? incoming.thumbnailUrl,
                    userAgent: existing.userAgent ?? incoming.userAgent,
                    isTopFrame: false,
                  };
          pageMetadata.set(tabId, merged);

          const changed = registry.enrichTab(tabId, merged, {
            preferTitle: merged.isTopFrame,
          });
          if (changed || youtubeAdded) {
            for (const item of registry.list(tabId)) {
              const cached = resolvedCache.get(item.id);
              if (cached) {
                resolvedCache.set(item.id, {
                  ...cached,
                  title: item.title,
                });
              }
            }
            await afterChange(tabId);
          }
          return { type: 'ack' as const };
        });
      }

      case 'manifest-body': {
        const tabId = sender.tab?.id;
        if (
          typeof tabId !== 'number' ||
          message.text.length > MAX_CAPTURED_MANIFEST_CHARS ||
          !message.text.trimStart().startsWith('#EXTM3U')
        ) {
          return Promise.resolve({ type: 'ack' });
        }
        return restored.then(async () => {
          const url = normalizeUrl(message.url);
          cacheManifestText(tabId, url, message.text);
          if (rememberChildrenFromManifest(tabId, url, message.text)) {
            await afterChange(tabId);
          }
          return { type: 'ack' as const };
        });
      }

      case 'dom-media': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number') {
          return Promise.resolve({ type: 'error', message: 'no tab for sender' });
        }
        return restored.then(async () => {
          let changed = false;
          for (const sighting of message.sightings) {
            const url = normalizeUrl(sighting.url);
            const classification = detect(
              { url, contentType: sighting.contentType, contentLength: null },
              registry.manifestUrls(tabId),
            );
            // A DOM `<video src>` is a media file by construction, so fall
            // back to 'progressive' when the URL alone is not conclusive.
            const { added } = registry.add(tabId, {
              id: stableId(tabId, url),
              kind: classification?.kind ?? 'progressive',
              source: 'dom',
              reason: classification?.reason ?? `<${sighting.tagName.toLowerCase()} src>`,
              pageUrl: message.pageUrl,
              url,
              title: message.title,
              thumbnailUrl: pageMetadata.get(tabId)?.thumbnailUrl ?? null,
              contentType: sighting.contentType,
              contentLength: null,
              detectedAt: Date.now(),
              requestContext: {
                referer: message.pageUrl,
                origin: null,
                userAgent: pageMetadata.get(tabId)?.userAgent ?? null,
                extraHeaders: {},
                cookieStoreId: null,
              },
            });
            changed ||= added;
          }
          const metadataChanged = registry.enrichTab(
            tabId,
            pageMetadata.get(tabId) ?? {
              title: message.title,
              thumbnailUrl: null,
              userAgent: null,
              isTopFrame: false,
            },
            { preferTitle: pageMetadata.get(tabId)?.isTopFrame ?? false },
          );
          if (changed || metadataChanged) await afterChange(tabId);
          return { type: 'ack' as const };
        });
      }

      default:
        return undefined;
    }
  }

  /**
   * Chrome's `runtime.onMessage` does **not** understand a returned promise: it
   * looks for a literal `true` to mean "a reply is coming later", and closes the
   * channel otherwise. Returning a promise — which is what the
   * `webextension-polyfill` style API accepts, and what this originally did —
   * makes every `sendMessage` resolve to `undefined` on Chromium.
   *
   * WXT resolves `browser` to raw `chrome` when no polyfill is present, so this
   * has to speak the callback protocol. Firefox accepts it too.
   */
  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const pending = handleMessage(message as Request, sender);
    if (!pending) return undefined;

    pending.then(sendResponse, (error: unknown) => {
      console.error('[sluice] message handler failed', error);
      sendResponse({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      } satisfies Response);
    });

    return true;
  });
});

/**
 * Fetches a manifest, replaying as much of the captured request context as the
 * platform allows.
 *
 * Forbidden browser-managed headers such as Referer, Origin, User-Agent and
 * Sec-Fetch-* are applied by a short-lived exact-URL DNR session rule. Ordinary
 * auth/token headers are supplied to fetch as well. The helper removes the rule
 * immediately after the request so page traffic is never affected.
 */
async function fetchManifest(url: string, context: RequestContext): Promise<string> {
  if (context.tabId !== undefined) {
    const captured = findCapturedManifest(capturedManifests, context.tabId, url);
    if (captured !== undefined) return captured;
  }
  let pageFailure: string | null = null;
  if (context.tabId !== undefined && context.frameId !== undefined) {
    const request: FrameFetchRequest = {
      type: 'fetch-media-bytes',
      url,
      headers: context.extraHeaders,
    };
    try {
      const fromFrame = (await browser.tabs.sendMessage(context.tabId, request, {
        frameId: context.frameId,
      })) as FrameFetchResponse;
      if (fromFrame.ok && typeof fromFrame.base64 === 'string') {
        const text = new TextDecoder().decode(base64ToBytes(fromFrame.base64));
        if (context.tabId !== undefined) cacheManifestText(context.tabId, url, text);
        return text;
      }
      pageFailure =
        fromFrame.error ??
        (fromFrame.status > 0 ? `page request returned HTTP ${fromFrame.status}` : null);
    } catch (error) {
      // The frame may have navigated or closed. The background replay below
      // remains useful for ordinary CDNs and resumable jobs.
      pageFailure = error instanceof Error ? error.message : String(error);
    }
  }

  let response: Awaited<ReturnType<typeof fetchWithRequestContext>>;
  try {
    response = await fetchWithRequestContext(url, context);
  } catch (error) {
    const backgroundFailure = error instanceof Error ? error.message : String(error);
    throw new Error(
      [pageFailure, `background request failed: ${backgroundFailure}`].filter(Boolean).join('; '),
      { cause: error },
    );
  }

  if (!response.ok) {
    const backgroundFailure = `background request returned HTTP ${response.status} from ${new URL(url).host}`;
    throw new Error([pageFailure, backgroundFailure].filter(Boolean).join('; '));
  }
  const text = await response.text();
  if (context.tabId !== undefined) cacheManifestText(context.tabId, url, text);
  return text;
}

function cacheManifestText(tabId: number, url: string, text: string): void {
  if (text.length > MAX_CAPTURED_MANIFEST_CHARS) return;
  if (capturedManifests.size >= MAX_CAPTURED_MANIFESTS) {
    const oldest = capturedManifests.keys().next();
    if (!oldest.done) capturedManifests.delete(oldest.value);
  }
  capturedManifests.set(manifestCacheKey(tabId, normalizeUrl(url)), text);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function requestContextForVariant(
  tabId: number,
  variant: ResolvedItem['variants'][number],
): RequestContext | undefined {
  const firstUrl =
    variant.initSegment?.url ??
    (Array.isArray(variant.segments) ? variant.segments[0]?.url : undefined);
  return firstUrl === undefined
    ? undefined
    : segmentRequestContexts.get(segmentRequestContextKey(tabId, firstUrl));
}

function segmentRequestContextKey(tabId: number, url: string): string {
  try {
    return `${tabId}:${new URL(url).origin}`;
  } catch {
    return `${tabId}:${url}`;
  }
}

/**
 * Firefox exposes the full document URL as `documentUrl`; Chrome exposes only an
 * origin as `initiator`. Neither is on the shared type, so `documentUrl` is read
 * defensively. Both are fallbacks — `Referer` is preferred, and the pipeline
 * applies it first.
 */
function firefoxDocumentUrl(details: object): string | null {
  return (details as { documentUrl?: string | null }).documentUrl ?? null;
}

async function cookieContextFor(
  tabId: number,
  frameId: number,
): Promise<{
  cookieStoreId: string | null;
  cookiePartitionKey: RequestContext['cookiePartitionKey'];
}> {
  let cookieStoreId: string | null = null;
  let cookiePartitionKey: RequestContext['cookiePartitionKey'] = null;
  try {
    const stores = await browser.cookies.getAllCookieStores();
    cookieStoreId = stores.find((store) => store.tabIds.includes(tabId))?.id ?? null;
  } catch {
    // The default store is correct for ordinary non-container tabs.
  }

  const cookies = browser.cookies as typeof browser.cookies & {
    getPartitionKey?: (details: { tabId: number; frameId: number }) => Promise<{
      partitionKey: NonNullable<RequestContext['cookiePartitionKey']>;
    }>;
  };
  try {
    cookiePartitionKey =
      (await cookies.getPartitionKey?.({ tabId, frameId }))?.partitionKey ?? null;
  } catch {
    // Firefox and older Chromium versions have no frame partition API.
  }
  return { cookieStoreId, cookiePartitionKey };
}
