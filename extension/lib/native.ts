// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Native messaging client — the extension's half of docs/protocol.md.
 *
 * The browser handles the framing; this deals in whole JSON messages. What it
 * adds is a request/response discipline over a channel that is really a stream:
 * `mux` is answered by a series of `progress` messages and eventually one `done`
 * or `error`, all correlated by jobId.
 */
import type { Browser } from 'wxt/browser';

export const HOST_NAME = 'dev.sluice.host';

export type FFmpegInfo = {
  found: boolean;
  version?: string;
  path?: string;
  reason?: string;
};

export type HostStatus =
  | {
      available: true;
      hostVersion: string;
      ffmpeg: FFmpegInfo;
      ytDlp: FFmpegInfo;
      outputRoots: string[];
    }
  | { available: false; reason: string };

export type MuxInput = { path: string; kind: 'video' | 'audio' | 'muxed' };

export type MuxRequest = {
  jobId: string;
  inputs: MuxInput[];
  container: 'mp4' | 'mkv';
  outputPath: string;
  durationSec?: number;
  deleteInputs?: boolean;
};

export type MuxResult =
  | { ok: true; outputPath: string; bytes: number }
  | { ok: false; code: string; message: string; detail?: string };

type HostMessage =
  | {
      type: 'ready';
      hostVersion: string;
      ffmpeg: FFmpegInfo;
      ytDlp?: FFmpegInfo;
      outputRoots?: string[];
    }
  | { type: 'progress'; jobId: string; percent?: number; speed?: string }
  | { type: 'done'; jobId: string; outputPath: string; bytes: number }
  | { type: 'error'; jobId?: string; code: string; message: string; detail?: string };

/** How long to wait for the host to answer a handshake before giving up. */
const HANDSHAKE_TIMEOUT_MS = 8000;

/**
 * Connects, handshakes, and disconnects.
 *
 * A short-lived port rather than a persistent one: the host is only needed at
 * the end of a download, and holding a native port open keeps a whole process
 * alive for the entire browser session.
 */
export async function probeHost(): Promise<HostStatus> {
  let port: Browser.runtime.Port;
  try {
    port = browser.runtime.connectNative(HOST_NAME);
  } catch (error) {
    return { available: false, reason: describeConnectFailure(error) };
  }

  try {
    const ready = await once(port, HANDSHAKE_TIMEOUT_MS, (message) =>
      message.type === 'ready' ? message : null,
    );
    return {
      available: true,
      hostVersion: ready.hostVersion,
      ffmpeg: ready.ffmpeg,
      ytDlp: ready.ytDlp ?? { found: false, reason: 'The companion app is too old for YouTube.' },
      outputRoots: ready.outputRoots ?? [],
    };
  } catch (error) {
    return { available: false, reason: describeConnectFailure(error) };
  } finally {
    port.disconnect();
  }
}

export type URLDownloadRequest = {
  jobId: string;
  url: string;
  outputPath: string;
  userAgent?: string;
};

type NativeCookie = {
  domain: string;
  path: string;
  name: string;
  value: string;
  secure: boolean;
  expirationDate?: number;
};

export async function runURLDownload(
  request: URLDownloadRequest,
  onProgress?: (percent: number | null, speed: string | null) => void,
  signal?: AbortSignal,
): Promise<MuxResult> {
  let port: Browser.runtime.Port;
  try {
    port = browser.runtime.connectNative(HOST_NAME);
  } catch (error) {
    return { ok: false, code: 'HOST_UNAVAILABLE', message: describeConnectFailure(error) };
  }

  return new Promise<MuxResult>((resolve) => {
    let settled = false;
    const finish = (result: MuxResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', cancel);
      port.disconnect();
      resolve(result);
    };
    const cancel = () => {
      port.postMessage({ type: 'cancel', jobId: request.jobId });
    };
    signal?.addEventListener('abort', cancel, { once: true });

    port.onMessage.addListener((raw: unknown) => {
      const message = raw as HostMessage;
      if ('jobId' in message && message.jobId && message.jobId !== request.jobId) return;
      if (message.type === 'progress') {
        onProgress?.(message.percent ?? null, message.speed ?? null);
      } else if (message.type === 'done') {
        finish({ ok: true, outputPath: message.outputPath, bytes: message.bytes });
      } else if (message.type === 'error') {
        finish({
          ok: false,
          code: message.code,
          message: message.message,
          ...(message.detail === undefined ? {} : { detail: message.detail }),
        });
      }
    });
    port.onDisconnect.addListener(() => {
      finish({
        ok: false,
        code: 'HOST_DISCONNECTED',
        message: describeConnectFailure(browser.runtime.lastError),
      });
    });
    void youtubeCookies()
      .then((cookies) => {
        port.postMessage({ type: 'download-url', ...request, cookies });
      })
      .catch((error: unknown) => {
        finish({
          ok: false,
          code: 'COOKIE_READ_FAILED',
          message: `The extension could not read the YouTube session: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
      });
  });
}

async function youtubeCookies(): Promise<NativeCookie[]> {
  const found = await browser.cookies.getAll({ domain: 'youtube.com' });
  return found.map((cookie) => {
    const result: NativeCookie = {
      domain: cookie.domain,
      path: cookie.path,
      name: cookie.name,
      value: cookie.value,
      secure: cookie.secure,
    };
    if (cookie.expirationDate !== undefined) result.expirationDate = cookie.expirationDate;
    return result;
  });
}

/**
 * Runs one mux, reporting progress until it finishes.
 *
 * Resolves with `ok: false` for an expected failure rather than throwing: "the
 * mux failed" is a state the queue has to render, not an exception to swallow.
 */
export async function runMux(
  request: MuxRequest,
  onProgress?: (percent: number | null, speed: string | null) => void,
): Promise<MuxResult> {
  let port: Browser.runtime.Port;
  try {
    port = browser.runtime.connectNative(HOST_NAME);
  } catch (error) {
    return { ok: false, code: 'HOST_UNAVAILABLE', message: describeConnectFailure(error) };
  }

  return new Promise<MuxResult>((resolve) => {
    let settled = false;
    const finish = (result: MuxResult) => {
      if (settled) return;
      settled = true;
      port.disconnect();
      resolve(result);
    };

    port.onMessage.addListener((raw: unknown) => {
      const message = raw as HostMessage;
      if ('jobId' in message && message.jobId && message.jobId !== request.jobId) return;

      switch (message.type) {
        case 'progress':
          onProgress?.(message.percent ?? null, message.speed ?? null);
          break;
        case 'done':
          finish({ ok: true, outputPath: message.outputPath, bytes: message.bytes });
          break;
        case 'error':
          finish({
            ok: false,
            code: message.code,
            message: message.message,
            ...(message.detail === undefined ? {} : { detail: message.detail }),
          });
          break;
        default:
          break;
      }
    });

    port.onDisconnect.addListener(() => {
      // Disconnecting before `done` means the host died or was never launched.
      finish({
        ok: false,
        code: 'HOST_DISCONNECTED',
        message: describeConnectFailure(browser.runtime.lastError),
      });
    });

    port.postMessage({ type: 'mux', ...request, transcode: null });
  });
}

/** Waits for the first message matching `select`, or rejects on timeout. */
function once<T>(
  port: Browser.runtime.Port,
  timeoutMs: number,
  select: (message: HostMessage) => T | null,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('The companion app did not respond.'));
    }, timeoutMs);

    const settle = (run: () => void) => {
      clearTimeout(timer);
      run();
    };

    port.onMessage.addListener((raw: unknown) => {
      const selected = select(raw as HostMessage);
      if (selected !== null) settle(() => resolve(selected));
    });
    port.onDisconnect.addListener(() => {
      settle(() => reject(new Error(describeConnectFailure(browser.runtime.lastError))));
    });

    port.postMessage({ type: 'hello', version: browser.runtime.getManifest().version });
  });
}

/**
 * Turns a native-messaging failure into something a user can act on.
 *
 * The browser's own message here is famously unhelpful — "Specified native
 * messaging host not found" says nothing about what to run.
 */
function describeConnectFailure(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error !== null && 'message' in error
        ? String((error as { message: unknown }).message)
        : String(error ?? '');

  if (/not found|no such native/i.test(raw)) {
    return 'The companion app is not registered. Build it and run `sluice-host install --chrome-id <id>`.';
  }
  if (/access|forbidden|permission/i.test(raw)) {
    return "The companion app refused this extension. Re-run `sluice-host install` with this extension's id.";
  }
  if (raw.trim() === '') {
    return 'The companion app could not be reached.';
  }
  return raw;
}
