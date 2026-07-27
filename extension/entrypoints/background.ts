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
import { detect, normalizeUrl, stableId } from '@/lib/detect';
import type { HeaderPair } from '@/lib/detect';
import { ingest } from '@/lib/pipeline';
import { MediaRegistry } from '@/lib/registry';
import { ResolveError, resolveMedia, resolveVariant } from '@/lib/resolve';
import type { ResolvedItem } from '@/lib/resolve';
import { JobManager, jobFor } from '@/lib/jobs';
import { shapeOf } from '@/lib/deliver';
import { chooseStrategy } from '@/lib/finalize';
import { probeHost } from '@/lib/native';
import { loadSettings } from '@/lib/settings';
import type { Request, Response } from '@/lib/messages';
import type { RegistrySnapshot } from '@/lib/types';
import { MemorySegmentStore, OpfsSegmentStore } from '@sluice/engine';
import type { SegmentStore } from '@sluice/engine';
import type { RequestContext } from '@sluice/manifests';

const SNAPSHOT_KEY = 'registry-snapshot';
const BADGE_COLOR = '#14b2cd';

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
  /**
   * Parsed manifests, keyed by detected-item id. Reopening the popup should not
   * refetch, and a master playlist's variants do not change under us. Cleared
   * with the tab, so it cannot outlive the page it describes.
   */
  const resolvedCache = new Map<string, ResolvedItem>();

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
        const added = ingest(
          {
            url: details.url,
            requestHeaders,
            responseHeaders: details.responseHeaders ?? [],
          },
          registry,
          {
            tabId: details.tabId,
            now: Date.now(),
            pageUrlFallback: firefoxDocumentUrl(details) ?? details.initiator ?? null,
          },
        );
        if (added) await afterChange(details.tabId);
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
        return restored.then(() => ({
          type: 'media-list' as const,
          items: registry.list(message.tabId),
        }));

      case 'resolve-media':
        return restored.then(async (): Promise<Response> => {
          const cached = resolvedCache.get(message.id);
          if (cached) return { type: 'media-resolved', item: cached };

          const detected = registry.list(message.tabId).find((item) => item.id === message.id);
          if (!detected) return { type: 'error', message: 'That media is no longer detected.' };

          try {
            const item = await resolveMedia(detected, fetchManifest);
            resolvedCache.set(message.id, item);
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
            const resolved = await resolveVariant(item, chosen, fetchManifest);
            const withSegments: ResolvedItem = {
              ...item,
              variants: item.variants.map((variant) =>
                variant.id === resolved.id ? resolved : variant,
              ),
            };
            resolvedCache.set(message.id, withSegments);

            const settings = await loadSettings();
            const pendingJob = jobFor(withSegments, resolved, Date.now(), settings);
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
              contentType: sighting.contentType,
              contentLength: null,
              detectedAt: Date.now(),
              requestContext: {
                referer: message.pageUrl,
                origin: originOf(message.pageUrl),
                userAgent: null,
                extraHeaders: {},
                cookieStoreId: null,
              },
            });
            changed ||= added;
          }
          if (changed) await afterChange(tabId);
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
 * Known gap: `Referer` and `Origin` are forbidden header names, so `fetch`
 * silently drops them. A CDN that gates on `Referer` will therefore still refuse
 * us. Replaying those properly needs a `declarativeNetRequest` rule scoped to
 * the in-flight request, which lands with the download engine in M3 — the
 * captured values are already stored, so nothing has to be re-detected.
 */
async function fetchManifest(url: string, context: RequestContext): Promise<string> {
  const response = await fetch(url, {
    // Cookies are the most common gate, and the browser attaches them itself.
    credentials: 'include',
    headers: context.extraHeaders,
    redirect: 'follow',
  });

  if (!response.ok) {
    throw new Error(
      response.status === 401 || response.status === 403
        ? `The server refused the request (HTTP ${response.status}). It likely requires headers the extension cannot yet replay.`
        : `The server returned HTTP ${response.status}.`,
    );
  }
  return response.text();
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

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
