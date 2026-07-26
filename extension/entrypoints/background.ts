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
import type { Request, Response } from '@/lib/messages';
import type { RegistrySnapshot } from '@/lib/types';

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
  let registry = new MediaRegistry();
  const pendingHeaders = new Map<string, HeaderPair[]>();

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

  browser.action.setBadgeBackgroundColor({ color: BADGE_COLOR });

  // --- Detection -----------------------------------------------------------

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
    ['requestHeaders'],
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
    ['responseHeaders'],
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
        registry.clearTab(details.tabId);
        await afterChange(details.tabId);
      });
    },
    { urls: ['<all_urls>'], types: ['main_frame'] },
  );

  browser.tabs.onRemoved.addListener((tabId) => {
    void restored.then(async () => {
      registry.clearTab(tabId);
      await persist();
    });
  });

  // --- Messaging -----------------------------------------------------------

  browser.runtime.onMessage.addListener(
    (message: Request, sender): Promise<Response> | undefined => {
      switch (message.type) {
        case 'list-media':
          return restored.then(() => ({
            type: 'media-list' as const,
            items: registry.list(message.tabId),
          }));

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
    },
  );
});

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
