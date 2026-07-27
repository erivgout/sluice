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

    const scan = () => {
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
      attributeFilter: ['src'],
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
