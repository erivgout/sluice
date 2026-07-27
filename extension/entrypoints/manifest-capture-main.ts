// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Runs in the page's MAIN world before the player starts.
 *
 * Some streaming services make a signed manifest URL single-use. Re-fetching
 * it from either the extension worker or the same frame returns 403 even while
 * the original response is playing. Cloning a fetch/XHR response is passive:
 * the player receives its untouched response and Sluice gets the playlist text
 * that was already delivered.
 */
import {
  describeSegment,
  encodeSocketTokenRequest,
  parseSocketTokenAck,
  parseSocketTokenRequest,
  withFreshSegmentToken,
} from '@/lib/socket-token';
import type { SocketTokenRequest } from '@/lib/socket-token';

const pendingKey = (namespace: string, ackId: number) => `${namespace}:${ackId}`;

const needsSocketToken = (url: string): boolean => {
  if (describeSegment(url)) return true;
  try {
    return /_init-\d+\.mp4$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
};

export default defineUnlistedScript(() => {
  const marker = Symbol.for('sluice.manifest-capture-installed');
  const page = window as typeof window & { [marker]?: boolean };
  if (page[marker]) return;
  page[marker] = true;

  const MAX_MANIFEST_CHARS = 5 * 1024 * 1024;
  const HLS_MIME = /(?:application|audio)\/(?:vnd\.apple\.mpegurl|x-mpegurl|mpegurl)/i;
  const originalWebSocketSend = WebSocket.prototype.send;
  const watchedSockets = new WeakSet<WebSocket>();
  const pendingTokenRequests = new Map<
    string,
    {
      resolve: (token: string) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  let tokenSocket: WebSocket | null = null;
  let tokenNamespace = '';
  let segmentTokenTemplate: Record<string, unknown> | null = null;
  let manifestTokenTemplate: Record<string, unknown> | null = null;
  let currentSessionId: string | null = null;
  let currentPlayerHeaders = new Headers();
  let nextAckId = 100_000_000 + Math.floor(Math.random() * 100_000_000);

  const watchSocket = (socket: WebSocket) => {
    if (watchedSockets.has(socket)) return;
    watchedSockets.add(socket);
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      const ack = parseSocketTokenAck(event.data);
      if (!ack) return;
      const key = pendingKey(ack.namespace, ack.ackId);
      const pending = pendingTokenRequests.get(key);
      if (!pending) return;
      pendingTokenRequests.delete(key);
      clearTimeout(pending.timeout);

      if (
        typeof ack.result === 'object' &&
        ack.result !== null &&
        typeof (ack.result as { token?: unknown }).token === 'string'
      ) {
        pending.resolve((ack.result as { token: string }).token);
        return;
      }
      const message =
        typeof ack.result === 'object' &&
        ack.result !== null &&
        typeof (ack.result as { error?: unknown }).error === 'string'
          ? (ack.result as { error: string }).error
          : 'The player did not return a media token.';
      pending.reject(new Error(message));
    });
  };

  const rememberTokenSocket = (socket: WebSocket, request: SocketTokenRequest) => {
    tokenSocket = socket;
    tokenNamespace = request.namespace;
    watchSocket(socket);
  };

  WebSocket.prototype.send = function (data: Parameters<WebSocket['send']>[0]) {
    if (typeof data === 'string') {
      const request = parseSocketTokenRequest(data);
      if (request) {
        const requestType = request.payload.requestType;
        if (requestType === 'segment') segmentTokenTemplate = { ...request.payload };
        if (requestType === 'manifest') manifestTokenTemplate = { ...request.payload };
        rememberTokenSocket(this, request);
      }
    }
    originalWebSocketSend.call(this, data);
  };

  const rememberSignedSegment = (value: string | URL | Request, init?: RequestInit) => {
    const url = typeof value === 'string' ? value : value instanceof URL ? value.href : value.url;
    try {
      const parsed = new URL(url);
      if (parsed.searchParams.get('requestType') !== 'segment') return;
      const sessionId = parsed.searchParams.get('sessionId');
      if (sessionId) currentSessionId = sessionId;
      const suppliedHeaders = value instanceof Request ? value.headers : init?.headers;
      if (suppliedHeaders) {
        const captured = new Headers(suppliedHeaders);
        const replayable = new Headers();
        for (const [name, headerValue] of captured) {
          if (/^(authorization|x-)/i.test(name)) replayable.set(name, headerValue);
        }
        if ([...replayable].length > 0) currentPlayerHeaders = replayable;
      }
    } catch {
      // Ignore non-URL fetch inputs.
    }
  };

  const requestToken = (namespace: string, payload: Record<string, unknown>): Promise<string> => {
    const socket = tokenSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('The page media session is not connected.'));
    }

    const ackId = nextAckId++;
    const key = pendingKey(namespace, ackId);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingTokenRequests.delete(key);
        reject(new Error('The page media token request timed out.'));
      }, 12_000);
      pendingTokenRequests.set(key, { resolve, reject, timeout });
      originalWebSocketSend.call(socket, encodeSocketTokenRequest(namespace, ackId, payload));
    });
  };

  const authorizeSegment = async (url: string): Promise<string> => {
    const parsed = new URL(url);
    const descriptor = describeSegment(parsed.toString());
    const videoId = segmentTokenTemplate?.videoId ?? manifestTokenTemplate?.videoId;
    if (typeof videoId !== 'string' || !currentSessionId) {
      throw new Error('The player has not established a downloadable media session yet.');
    }

    const payload = descriptor
      ? {
          ...segmentTokenTemplate,
          requestType: 'segment',
          variant: descriptor.variant,
          segIdx: descriptor.segIdx,
          track: descriptor.track,
          videoId,
          segmentUrl: descriptor.pathname,
        }
      : {
          ...manifestTokenTemplate,
          requestType: 'manifest',
          manifestUrl: parsed.pathname,
          videoId,
        };
    const token = await requestToken(tokenNamespace, payload);
    return withFreshSegmentToken(parsed.toString(), token, currentSessionId);
  };

  const publish = (url: string, text: string) => {
    if (text.length > MAX_MANIFEST_CHARS || !text.trimStart().startsWith('#EXTM3U')) return;
    window.postMessage(
      {
        source: 'sluice-manifest-capture',
        url,
        text,
      },
      '*',
    );
  };

  const inspectResponse = (response: Response) => {
    const contentType = response.headers.get('content-type') ?? '';
    if (!/\.m3u8(?:$|[?#])/i.test(response.url) && !HLS_MIME.test(contentType)) return;
    void response
      .clone()
      .text()
      .then((text) => publish(response.url, text))
      .catch(() => undefined);
  };

  const originalFetch = window.fetch;
  window.fetch = async function (...args: Parameters<typeof fetch>): Promise<Response> {
    rememberSignedSegment(args[0], args[1]);
    const response = await originalFetch.apply(this, args);
    inspectResponse(response);
    return response;
  };

  /**
   * The extension worker cannot reproduce a page request's network identity on
   * every CDN. Let the isolated content script ask this MAIN-world bridge to
   * fetch a segment as the same frame that is already playing it.
   */
  window.addEventListener('message', (event) => {
    if (event.source !== window || typeof event.data !== 'object' || event.data === null) return;
    const data = event.data as {
      source?: unknown;
      requestId?: unknown;
      url?: unknown;
      headers?: unknown;
    };
    if (
      data.source !== 'sluice-page-fetch-request' ||
      typeof data.requestId !== 'string' ||
      typeof data.url !== 'string' ||
      !/^https?:\/\//i.test(data.url)
    ) {
      return;
    }

    const headers = new Headers();
    if (typeof data.headers === 'object' && data.headers !== null) {
      for (const [name, value] of Object.entries(data.headers)) {
        if (
          typeof value === 'string' &&
          /^(authorization|accept|accept-language|range|x-requested-with|x-.*token.*|x-.*auth.*|x-api-key)$/i.test(
            name,
          )
        ) {
          headers.set(name, value);
        }
      }
    }
    for (const [name, value] of currentPlayerHeaders) headers.set(name, value);

    void (needsSocketToken(data.url) ? authorizeSegment(data.url) : Promise.resolve(data.url))
      .then((url) =>
        originalFetch(url, {
          credentials: 'include',
          redirect: 'follow',
          headers,
        }),
      )
      .then(async (response) => {
        const bytes = await response.arrayBuffer();
        window.postMessage(
          {
            source: 'sluice-page-fetch-response',
            requestId: data.requestId,
            ok: response.ok,
            status: response.status,
            bytes,
            ...(!response.ok
              ? { error: `The freshly signed page request returned HTTP ${response.status}.` }
              : {}),
          },
          '*',
          [bytes],
        );
      })
      .catch((error: unknown) => {
        window.postMessage(
          {
            source: 'sluice-page-fetch-response',
            requestId: data.requestId,
            ok: false,
            status: 0,
            error: error instanceof Error ? error.message : String(error),
          },
          '*',
        );
      });
  });

  const originalOpen = XMLHttpRequest.prototype.open;
  function patchedOpen(this: XMLHttpRequest, method: string, url: string | URL): void;
  function patchedOpen(
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async: boolean,
    username?: string | null,
    password?: string | null,
  ): void;
  function patchedOpen(
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async = true,
    username?: string | null,
    password?: string | null,
  ): void {
    rememberSignedSegment(url);
    this.addEventListener(
      'load',
      () => {
        if (this.responseType !== '' && this.responseType !== 'text') return;
        const contentType = this.getResponseHeader('content-type') ?? '';
        if (!/\.m3u8(?:$|[?#])/i.test(this.responseURL) && !HLS_MIME.test(contentType)) return;
        try {
          publish(this.responseURL, this.responseText);
        } catch {
          // A non-text response cannot expose responseText.
        }
      },
      { once: true },
    );
    originalOpen.call(this, method, url, async, username, password);
  }
  XMLHttpRequest.prototype.open = patchedOpen;
});
