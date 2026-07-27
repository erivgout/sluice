// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The download scheduler — PLAN §5.6.
 *
 * Transport-agnostic on purpose: the fetcher, the store, the clock and the
 * randomness are all injected, so the retry and backoff behaviour can be tested
 * deterministically in plain Node rather than by waiting on real timers against
 * a real network.
 *
 * Defaults, from the plan: 6 concurrent segment requests (configurable 1–16),
 * 4 attempts, exponential backoff with jitter from a 500 ms base.
 */
import type { ByteRange, RequestContext, Segment } from '@sluice/manifests';
import { CancelledError, DownloadError, classifyStatus } from './errors';
import { INIT_SEQUENCE } from './store';
import type { SegmentBytes, SegmentStore } from './store';
import { isTerminal, totalSegments } from './job';
import type { Job, JobError, Progress, TrackPlan } from './job';

export const DEFAULT_CONCURRENCY = 6;
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 16;
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_BACKOFF_BASE_MS = 500;
/** Persist the job record every N completed segments (PLAN §5.6). */
export const DEFAULT_PERSIST_EVERY = 20;

export type FetchSegment = (request: {
  url: string;
  byteRange: ByteRange | null;
  context: RequestContext;
  signal: AbortSignal;
}) => Promise<SegmentBytes>;

export type SchedulerOptions = {
  concurrency?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  /** Injected so tests are deterministic; defaults to `Math.random`. */
  random?: () => number;
  /** Injected so tests do not wait on real timers. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  onProgress?: (progress: Progress) => void;
  /** Called every `persistEvery` segments and on every state change. */
  onPersist?: (job: Job) => void | Promise<void>;
  persistEvery?: number;
};

export function clampConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CONCURRENCY;
  return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.trunc(value)));
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new CancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** One unit of work: fetch a segment and write it to the store. */
type Task = { track: TrackPlan; segment: Segment; sequence: number };

/**
 * Runs one job to completion. Returns the job in its final state; it never
 * rejects for an expected failure, because "this download failed" is a state the
 * UI has to render rather than an exception to swallow at a call site.
 */
export class DownloadScheduler {
  readonly #store: SegmentStore;
  readonly #fetch: FetchSegment;
  readonly #options: Required<Omit<SchedulerOptions, 'onProgress' | 'onPersist'>> &
    Pick<SchedulerOptions, 'onProgress' | 'onPersist'>;
  readonly #controller = new AbortController();

  #completed = 0;
  #total = 0;
  #bytes = 0;
  #sincePersist = 0;

  constructor(store: SegmentStore, fetchSegment: FetchSegment, options: SchedulerOptions = {}) {
    this.#store = store;
    this.#fetch = fetchSegment;
    this.#options = {
      concurrency: clampConcurrency(options.concurrency),
      maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      backoffBaseMs: options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
      random: options.random ?? Math.random,
      sleep: options.sleep ?? defaultSleep,
      persistEvery: options.persistEvery ?? DEFAULT_PERSIST_EVERY,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options.onPersist ? { onPersist: options.onPersist } : {}),
    };
  }

  /** Aborts in-flight requests. The staged segments are left for a resume. */
  cancel(): void {
    this.#controller.abort();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  async run(job: Job): Promise<Job> {
    if (isTerminal(job.state)) return job;

    this.#total = totalSegments(job);
    this.#bytes = await this.#store.size(job.id);

    // Resume: ask the store what is already on disk rather than trusting a
    // persisted counter. This is what makes a mid-download eviction cost only
    // the segments that were actually in flight.
    const pending: Task[] = [];
    for (const track of job.tracks) {
      const done = new Set(await this.#store.list(job.id, track.trackId));

      if (track.initSegment && !done.has(INIT_SEQUENCE)) {
        pending.push({ track, segment: track.initSegment, sequence: INIT_SEQUENCE });
      }
      for (const segment of track.segments) {
        if (!done.has(segment.sequence)) {
          pending.push({ track, segment, sequence: segment.sequence });
        }
      }
    }

    this.#completed = this.#total - pending.length;

    const running: Job = { ...job, state: 'running', error: null };
    await this.#persist(running, true);
    this.#report(running);

    if (pending.length === 0) return this.#finish(running, 'completed', null);

    // Held in an object rather than a plain `let`: the workers assign to it
    // from inside a closure, and TypeScript's control-flow analysis would
    // otherwise narrow it to `null` after the `await Promise.all` below.
    const outcome: { failure: JobError | null } = { failure: null };
    let cursor = 0;

    const worker = async (): Promise<void> => {
      for (;;) {
        if (outcome.failure !== null || this.#controller.signal.aborted) return;
        const task = pending[cursor++];
        if (task === undefined) return;

        try {
          await this.#downloadOne(running, task);
        } catch (error) {
          if (outcome.failure !== null) return;
          outcome.failure = toJobError(error, task);
          // Stop the other workers promptly rather than letting them finish the
          // rest of the queue against a server that is refusing us.
          this.#controller.abort();
          return;
        }

        this.#completed++;
        this.#sincePersist++;
        this.#report(running);
        if (this.#sincePersist >= this.#options.persistEvery) {
          this.#sincePersist = 0;
          await this.#persist(running, false);
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(this.#options.concurrency, pending.length) },
      () => worker(),
    );
    await Promise.all(workers);

    const { failure } = outcome;
    if (failure !== null) {
      return this.#finish(running, failure.code === 'CANCELLED' ? 'cancelled' : 'failed', failure);
    }
    if (this.#controller.signal.aborted) {
      return this.#finish(running, 'cancelled', {
        code: 'CANCELLED',
        message: 'The download was cancelled.',
      });
    }
    return this.#finish(running, 'completed', null);
  }

  async #downloadOne(job: Job, task: Task): Promise<void> {
    const { maxAttempts, backoffBaseMs, random, sleep } = this.#options;

    for (let attempt = 1; ; attempt++) {
      if (this.#controller.signal.aborted) throw new CancelledError();

      try {
        const data = await this.#fetch({
          url: task.segment.url,
          byteRange: task.segment.byteRange,
          context: job.requestContext,
          signal: this.#controller.signal,
        });

        // A range request that comes back the wrong length means the server
        // ignored the Range header and sent the whole file. Writing that as a
        // segment would corrupt the output silently.
        const expected = task.segment.byteRange?.length;
        if (expected !== undefined && data.byteLength !== expected) {
          throw new DownloadError(
            'RANGE_MISMATCH',
            `Expected ${expected} bytes for segment ${task.sequence} but received ${data.byteLength}. The server may not support range requests.`,
            { retryable: false },
          );
        }

        try {
          await this.#store.write(job.id, task.track.trackId, task.sequence, data);
        } catch (error) {
          throw new DownloadError('STORAGE_FAILED', 'Could not write the segment to disk.', {
            retryable: false,
            cause: error,
          });
        }

        this.#bytes += data.byteLength;
        return;
      } catch (error) {
        if (this.#controller.signal.aborted) throw new CancelledError();

        const failure = asDownloadError(error);
        if (!failure.retryable || attempt >= maxAttempts) throw failure;

        // Exponential backoff with full jitter: base * 2^(attempt-1), scaled by
        // a random factor so a whole wave of failed segments does not retry in
        // lockstep and hammer the origin.
        const ceiling = backoffBaseMs * 2 ** (attempt - 1);
        await sleep(Math.round(ceiling * random()), this.#controller.signal);
      }
    }
  }

  async #finish(job: Job, state: Job['state'], error: JobError | null): Promise<Job> {
    const finished: Job = { ...job, state, error };
    await this.#persist(finished, true);
    this.#report(finished);
    return finished;
  }

  #report(job: Job): void {
    this.#options.onProgress?.({
      jobId: job.id,
      state: job.state,
      completedSegments: this.#completed,
      totalSegments: this.#total,
      fraction: this.#total === 0 ? 1 : this.#completed / this.#total,
      bytesWritten: this.#bytes,
    });
  }

  async #persist(job: Job, always: boolean): Promise<void> {
    if (!always && !this.#options.onPersist) return;
    await this.#options.onPersist?.(job);
  }
}

function asDownloadError(error: unknown): DownloadError {
  if (error instanceof DownloadError) return error;
  if (error instanceof Error && error.name === 'AbortError') return new CancelledError();
  // An unrecognised throw is most likely a transient network fault, which is
  // exactly the case retrying is for.
  return new DownloadError(
    'RETRIES_EXHAUSTED',
    error instanceof Error ? error.message : String(error),
    { retryable: true, cause: error },
  );
}

function toJobError(error: unknown, task: Task): JobError {
  const failure = asDownloadError(error);
  return {
    code: failure.code,
    message: failure.message,
    trackId: task.track.trackId,
    sequence: task.sequence,
  };
}

export { classifyStatus };
