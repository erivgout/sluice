// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Isolated-world bridge for the early MAIN-world response observer.
 */
import type { Request } from '@/lib/messages';
import type { FrameFetchRequest, FrameFetchResponse } from '@/lib/messages';

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_start',
  allFrames: true,

  async main() {
    window.addEventListener('message', (event) => {
      if (event.source !== window || typeof event.data !== 'object' || event.data === null) return;
      const data = event.data as {
        source?: unknown;
        url?: unknown;
        text?: unknown;
      };
      if (
        data.source !== 'sluice-manifest-capture' ||
        typeof data.url !== 'string' ||
        typeof data.text !== 'string'
      ) {
        return;
      }
      const message: Request = {
        type: 'manifest-body',
        pageUrl: location.href,
        url: data.url,
        text: data.text,
      };
      void browser.runtime.sendMessage(message).catch(() => undefined);
    });

    browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (
        typeof message !== 'object' ||
        message === null ||
        (message as { type?: unknown }).type !== 'fetch-media-bytes'
      ) {
        return undefined;
      }

      const request = message as Partial<FrameFetchRequest>;
      if (
        typeof request.url !== 'string' ||
        !/^https?:\/\//i.test(request.url) ||
        typeof request.headers !== 'object' ||
        request.headers === null
      ) {
        sendResponse({ ok: false, status: 0 } satisfies FrameFetchResponse);
        return undefined;
      }

      const requestId = crypto.randomUUID();
      let settled = false;
      const finish = (response: FrameFetchResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        window.removeEventListener('message', onResponse);
        sendResponse(response);
      };
      const onResponse = (event: MessageEvent) => {
        if (event.source !== window || typeof event.data !== 'object' || event.data === null)
          return;
        const data = event.data as {
          source?: unknown;
          requestId?: unknown;
          ok?: unknown;
          status?: unknown;
          bytes?: unknown;
          error?: unknown;
        };
        if (
          data.source !== 'sluice-page-fetch-response' ||
          data.requestId !== requestId ||
          typeof data.ok !== 'boolean' ||
          typeof data.status !== 'number'
        ) {
          return;
        }
        finish({
          ok: data.ok,
          status: data.status,
          ...(typeof data.error === 'string' ? { error: data.error } : {}),
          ...(data.ok && data.bytes instanceof ArrayBuffer
            ? { base64: arrayBufferToBase64(data.bytes) }
            : {}),
        });
      };
      const timeout = setTimeout(() => finish({ ok: false, status: 0 }), 30_000);
      window.addEventListener('message', onResponse);
      window.postMessage(
        {
          source: 'sluice-page-fetch-request',
          requestId,
          url: request.url,
          headers: request.headers,
        },
        '*',
      );
      return true;
    });

    await injectScript('/manifest-capture-main.js', { keepInDom: true });
  },
});

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunks: string[] = [];
  const CHUNK_SIZE = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + CHUNK_SIZE)));
  }
  return btoa(chunks.join(''));
}
