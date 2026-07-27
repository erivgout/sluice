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
  isPlaylistUrl,
  parseSocketTokenAck,
  parseSocketTokenRequest,
  withFreshManifestToken,
  withFreshSegmentToken,
} from '@/lib/socket-token';
import type { SocketTokenRequest } from '@/lib/socket-token';

const pendingKey = (namespace: string, ackId: number) => `${namespace}:${ackId}`;

const SEGMENT_ONLY_FIELDS = new Set(['variant', 'segIdx', 'track', 'segmentUrl']);

const withoutSegmentFields = (
  template: Record<string, unknown> | null,
): Record<string, unknown> => {
  if (!template) return {};
  return Object.fromEntries(
    Object.entries(template).filter(([name]) => !SEGMENT_ONLY_FIELDS.has(name)),
  );
};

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
  /** Hosts this page signs its own media requests to. */
  const signedOrigins = new Set<string>();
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

  // Manifest requests count as well as segments: the player signs the master
  // before it ever asks for media, so that is where the session id and the
  // signing host first appear, and a child playlist may need re-signing before
  // playback has reached a segment.
  const rememberSignedRequest = (value: string | URL | Request, init?: RequestInit) => {
    const url = typeof value === 'string' ? value : value instanceof URL ? value.href : value.url;
    try {
      const parsed = new URL(url);
      const requestType = parsed.searchParams.get('requestType');
      if (requestType !== 'segment' && requestType !== 'manifest') return;
      signedOrigins.add(parsed.origin);
      const sessionId = parsed.searchParams.get('sessionId');
      if (sessionId) currentSessionId = sessionId;
      // Headers, unlike the session id, are taken only from segment requests:
      // a manifest request can carry headers a media request must not repeat.
      const suppliedHeaders =
        requestType === 'segment'
          ? value instanceof Request
            ? value.headers
            : init?.headers
          : null;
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

  /**
   * A playlist is re-signed only on a host this page has itself signed a
   * request to, and only once a token session exists. An ordinary CDN's
   * playlist must be replayed exactly as the page produced it — signing that
   * would add query values the server never issued.
   */
  const requiresFreshToken = (url: string): boolean => {
    if (needsSocketToken(url)) return true;
    if (!isPlaylistUrl(url) || currentSessionId === null) return false;
    if (manifestTokenTemplate === null && segmentTokenTemplate === null) return false;
    try {
      return signedOrigins.has(new URL(url).origin);
    } catch {
      return false;
    }
  };

  const authorizeMedia = async (url: string): Promise<string> => {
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
          // A player that only ever signed segments still carries the session
          // fields a manifest token needs; its per-segment fields do not apply.
          ...(manifestTokenTemplate ?? withoutSegmentFields(segmentTokenTemplate)),
          requestType: 'manifest',
          manifestUrl: parsed.pathname,
          videoId,
        };
    const token = await requestToken(tokenNamespace, payload);
    return isPlaylistUrl(parsed.toString())
      ? withFreshManifestToken(parsed.toString(), token, currentSessionId)
      : withFreshSegmentToken(parsed.toString(), token, currentSessionId);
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
    rememberSignedRequest(args[0], args[1]);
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

    const resigned = requiresFreshToken(data.url);
    void (resigned ? authorizeMedia(data.url) : Promise.resolve(data.url))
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
              ? {
                  error: `The ${resigned ? 'freshly signed ' : ''}page request returned HTTP ${response.status}.`,
                }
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
    rememberSignedRequest(url);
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
