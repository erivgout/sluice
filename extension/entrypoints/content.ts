// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * DOM scan — the *secondary* detector.
 *
 * This only finds old-style progressive pages where `<video src="…mp4">` is
 * literally true. Anything using Media Source Extensions hands the element a
 * `blob:` URL backed by an in-memory buffer, which is meaningless outside the
 * page's own JS context — those are caught by network observation instead.
 */
import type { DomMediaSighting, Request } from '@/lib/messages';

/** Coalesce bursts of DOM mutations from SPA route changes into one scan. */
const RESCAN_DEBOUNCE_MS = 500;

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_idle',
  // Embedded cross-origin players own their own DOM; the top page cannot see
  // the <video> element inside them, but a content script in that frame can.
  allFrames: true,

  main() {
    const reported = new Set<string>();
    let reportedMetadata = '';

    const scan = () => {
      const metadata = pageMetadata();
      const metadataKey = JSON.stringify(metadata);
      if (metadataKey !== reportedMetadata) {
        reportedMetadata = metadataKey;
        const metadataMessage: Request = {
          type: 'page-metadata',
          pageUrl: location.href,
          ...metadata,
        };
        void browser.runtime.sendMessage(metadataMessage).catch(() => undefined);
      }

      const sightings = collectSightings().filter((sighting) => {
        if (reported.has(sighting.url)) return false;
        reported.add(sighting.url);
        return true;
      });
      if (sightings.length === 0) return;

      const message: Request = {
        type: 'dom-media',
        pageUrl: location.href,
        title: pageTitle(),
        sightings,
      };
      // The worker may be asleep; a rejected send is not worth surfacing.
      void browser.runtime.sendMessage(message).catch(() => undefined);
    };

    scan();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(scan, RESCAN_DEBOUNCE_MS);
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'poster', 'content'],
    });

    browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (
        typeof message !== 'object' ||
        message === null ||
        (message as { type?: unknown }).type !== 'fetch-manifest-text'
      ) {
        return undefined;
      }
      const rawUrl = (message as { url?: unknown }).url;
      if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl)) {
        sendResponse({ ok: false, status: 0 });
        return undefined;
      }

      void fetch(rawUrl, { credentials: 'include', redirect: 'follow' })
        .then(async (response) => {
          sendResponse({
            ok: response.ok,
            status: response.status,
            ...(response.ok ? { text: await response.text() } : {}),
          });
        })
        .catch(() => sendResponse({ ok: false, status: 0 }));
      return true;
    });
  },
});

function collectSightings(): DomMediaSighting[] {
  const sightings: DomMediaSighting[] = [];

  for (const element of document.querySelectorAll('video, audio, source')) {
    const raw = element.getAttribute('src');
    if (!raw) continue;

    // blob: is an MSE buffer, data: is already in the page. Neither is fetchable.
    if (/^(blob|data|about|javascript):/i.test(raw)) continue;

    let url: string;
    try {
      url = new URL(raw, document.baseURI).toString();
    } catch {
      continue;
    }

    sightings.push({
      url,
      tagName: element.tagName,
      contentType: element.getAttribute('type'),
    });
  }

  return sightings;
}

/** Best-effort title, preferring Open Graph over the often-decorated `<title>`. */
function pageTitle(): string | null {
  const og = document
    .querySelector('meta[property="og:title"], meta[name="og:title"]')
    ?.getAttribute('content')
    ?.trim();
  if (og) return og;
  const title = document.title.trim();
  return title === '' ? null : title;
}

function pageMetadata(): {
  title: string | null;
  thumbnailUrl: string | null;
  userAgent: string | null;
  isTopFrame: boolean;
} {
  return {
    title: pageTitle(),
    thumbnailUrl: thumbnailUrl(),
    userAgent: navigator.userAgent || null,
    isTopFrame: window.top === window,
  };
}

function thumbnailUrl(): string | null {
  const raw =
    document.querySelector('video[poster]')?.getAttribute('poster') ??
    document
      .querySelector('meta[property="og:image"], meta[name="og:image"], meta[name="twitter:image"]')
      ?.getAttribute('content');
  if (!raw || /^(blob|data|about|javascript):/i.test(raw)) return null;

  try {
    return new URL(raw, document.baseURI).toString();
  } catch {
    return null;
  }
}
