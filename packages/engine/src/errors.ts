// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Error taxonomy for the download engine.
 *
 * The distinction that matters is **retryable vs fatal**. A stream is hundreds
 * of segments; burning four attempts with exponential backoff on each of them
 * because the CDN is going to say 403 every time turns a two-second failure into
 * a multi-minute one. So a failure that will not change on retry says so.
 */

/** Machine-readable codes, mirrored in the UI's error copy. */
export type ErrorCode =
  /** 401/403 — the request context we replayed was not enough. */
  | 'AUTH_REFUSED'
  /** 404/410 — the segment is not there and will not appear. */
  | 'SEGMENT_MISSING'
  /** Ran out of attempts on a retryable failure. */
  | 'RETRIES_EXHAUSTED'
  /** The server sent fewer or more bytes than the requested range. */
  | 'RANGE_MISMATCH'
  /** Writing to the segment store failed — usually the disk quota. */
  | 'STORAGE_FAILED'
  /** The user cancelled. */
  | 'CANCELLED';

export class DownloadError extends Error {
  override readonly name = 'DownloadError';
  readonly code: ErrorCode;
  /** False when retrying could not possibly help. */
  readonly retryable: boolean;
  /** HTTP status, when the failure came from a response. */
  readonly status: number | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    options: { retryable?: boolean; status?: number; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
  }
}

export class CancelledError extends DownloadError {
  constructor(message = 'The download was cancelled.') {
    super('CANCELLED', message, { retryable: false });
  }
}

/**
 * Maps an HTTP status onto the taxonomy.
 *
 * PLAN §5.6 names 401 and 403 as fatal. 404 and 410 are treated the same way for
 * the same reason — a missing segment is not going to appear on the fourth
 * attempt, and a manifest that references one is broken in a way retrying cannot
 * fix. Everything else, including 408, 429 and the 5xx range, is worth retrying.
 */
export function classifyStatus(status: number): DownloadError | null {
  if (status >= 200 && status < 300) return null;

  if (status === 401 || status === 403) {
    return new DownloadError(
      'AUTH_REFUSED',
      `The server refused the request (HTTP ${status}). The original page's cookies or headers could not be replayed.`,
      { retryable: false, status },
    );
  }

  if (status === 404 || status === 410) {
    return new DownloadError(
      'SEGMENT_MISSING',
      `The segment is not on the server (HTTP ${status}).`,
      {
        retryable: false,
        status,
      },
    );
  }

  return new DownloadError('RETRIES_EXHAUSTED', `The server returned HTTP ${status}.`, {
    retryable: true,
    status,
  });
}
