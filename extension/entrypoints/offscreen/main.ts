// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Offscreen document.
 *
 * It exists for one reason: `URL.createObjectURL` does not exist in an MV3
 * service worker, and `chrome.downloads.download` needs a URL. Concatenating a
 * track's OPFS segments into a Blob and minting an object URL for it therefore
 * has to happen in a document.
 *
 * Reading OPFS here rather than in the worker also keeps the data disk-backed:
 * the store hands back `File` handles, and `new Blob([...files])` references
 * them without loading a multi-gigabyte download into memory.
 */
import { OpfsSegmentStore } from '@sluice/engine';
import type { OffscreenRequest, OffscreenResponse } from '@/lib/offscreen-messages';

const store = new OpfsSegmentStore();

/**
 * Object URLs held until the download has been handed off. Revoking too early
 * cancels the download; never revoking leaks the whole blob for the lifetime of
 * the document.
 */
const held = new Map<string, string>();

browser.runtime.onMessage.addListener(
  (message: OffscreenRequest, _sender, sendResponse: (response: OffscreenResponse) => void) => {
    if (message.target !== 'offscreen') return undefined;

    void (async () => {
      try {
        sendResponse(await handle(message));
      } catch (error) {
        sendResponse({
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    // Keep the message channel open for the async reply.
    return true;
  },
);

async function handle(message: OffscreenRequest): Promise<OffscreenResponse> {
  switch (message.kind) {
    case 'assemble': {
      const parts = await store.parts(message.jobId, message.trackId);
      if (parts.length === 0) {
        return { ok: false, message: 'No segments were staged for that track.' };
      }

      const blob = new Blob(parts, { type: message.mimeType });
      const url = URL.createObjectURL(blob);
      held.set(message.handle, url);
      return { ok: true, url, bytes: blob.size };
    }

    case 'release': {
      const url = held.get(message.handle);
      if (url) {
        URL.revokeObjectURL(url);
        held.delete(message.handle);
      }
      return { ok: true, url: '', bytes: 0 };
    }

    default:
      return { ok: false, message: 'Unknown offscreen request.' };
  }
}
