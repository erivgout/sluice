// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Download orchestration.
 *
 * Deliberately transport-agnostic: nothing here references `chrome.*` or
 * `browser.*`, and the fetcher, store, clock and randomness are all injected.
 * That is what lets the scheduler's retry, backoff and resume behaviour be
 * tested in plain Node instead of against a real browser and a real network.
 */

export { DownloadScheduler, clampConcurrency } from './scheduler';
export {
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_PERSIST_EVERY,
  MAX_CONCURRENCY,
  MIN_CONCURRENCY,
} from './scheduler';
export type { FetchSegment, SchedulerOptions } from './scheduler';

export { createJob, isTerminal, totalSegments } from './job';
export type { Job, JobError, JobState, Progress, TrackPlan } from './job';

export { INIT_SEQUENCE, MemorySegmentStore, OpfsSegmentStore } from './store';
export type { SegmentStore } from './store';

export { CancelledError, DownloadError, classifyStatus } from './errors';
export type { ErrorCode } from './errors';

/** Bumped when the persisted job shape changes incompatibly. */
export const ENGINE_PROTOCOL_VERSION = 1;
