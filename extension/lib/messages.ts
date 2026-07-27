// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Message contract between the content script, the popup and the background
 * worker. One discriminated union in one file, so a new message type cannot be
 * added on one side without the other side failing to typecheck.
 */
import type { JobRecord } from './jobs';
import type { HostStatus } from './native';
import type { ResolvedItem } from './resolve';
import type { DetectedMedia } from './types';

/** Media the content script found in the DOM (PLAN §2.1: secondary detector). */
export type DomMediaSighting = {
  url: string;
  /** The `<video>` / `<audio>` / `<source>` tag it came from. */
  tagName: string;
  contentType: string | null;
};

export type Request =
  /** Popup asking for what has been detected in a tab. */
  | { type: 'list-media'; tabId: number }
  /** Popup asking for a detected item's manifest to be fetched and parsed. */
  | { type: 'resolve-media'; tabId: number; id: string }
  /** Popup asking to download a chosen variant. */
  | {
      type: 'start-download';
      tabId: number;
      id: string;
      variantId: string;
      confirmedWithoutHost?: boolean;
    }
  /** Popup asking for the download queue. */
  | { type: 'list-jobs' }
  | { type: 'cancel-job'; jobId: string }
  | { type: 'resume-job'; jobId: string }
  | { type: 'remove-job'; jobId: string }
  /** Re-run delivery for a job whose segments are already downloaded. */
  | { type: 'retry-delivery'; jobId: string }
  /** Reveal a finished file in the OS file manager. */
  | { type: 'open-folder'; jobId: string }
  /** Popup asking whether the companion app is reachable. */
  | { type: 'host-status' }
  /** Content script reporting a DOM scan result. */
  | { type: 'dom-media'; pageUrl: string; title: string | null; sightings: DomMediaSighting[] };

export type Response =
  | { type: 'media-list'; items: DetectedMedia[] }
  | { type: 'media-resolved'; item: ResolvedItem }
  | { type: 'job-list'; jobs: JobRecord[] }
  | { type: 'job-started'; job: JobRecord }
  | { type: 'download-warning'; message: string }
  | { type: 'host-status'; status: HostStatus }
  | { type: 'ack' }
  | { type: 'error'; message: string };
