// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Messages between the background worker and the offscreen document.
 *
 * Kept separate from lib/messages.ts because these never leave the extension's
 * own internals — the popup and content script have no business seeing them,
 * and `target: 'offscreen'` lets both listeners share one `onMessage` channel
 * without either handling the other's traffic.
 */

export type OffscreenRequest = { target: 'offscreen' } & (
  | {
      kind: 'assemble';
      jobId: string;
      trackId: string;
      mimeType: string;
      /** Correlates the later `release`, so the object URL can be revoked. */
      handle: string;
    }
  | { kind: 'release'; handle: string }
);

export type OffscreenResponse =
  { ok: true; url: string; bytes: number } | { ok: false; message: string };
