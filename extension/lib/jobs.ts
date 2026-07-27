// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The extension's side of the download engine: turning a user's variant pick
 * into a job, running it, persisting it, and resuming it after the worker dies.
 *
 * The engine itself knows nothing about browsers. This module is the seam —
 * it supplies the fetcher and the store, and owns `storage.local`.
 */
import {
  DownloadScheduler,
  classifyStatus,
  createJob,
  isTerminal,
  totalSegments,
} from '@sluice/engine';
import type { Job, Progress, SegmentStore, TrackPlan } from '@sluice/engine';
import type { RequestContext, Variant } from '@sluice/manifests';
import { deliver } from './deliver';
import type { DeliveryOutcome } from './deliver';
import { stableId } from './detect';
import type { ResolvedItem } from './resolve';
import { loadSettings } from './settings';

/** `chrome.storage.local` key holding every known job, by id. */
export const JOBS_KEY = 'jobs';

export type JobRecord = Job & {
  /** Cached so the queue can render without re-reading the store. */
  progress: { completed: number; total: number; bytes: number };
  /**
   * Set once every segment is downloaded and the file has been produced — or
   * could not be. A job is not finished when its segments are; it is finished
   * when there is something the user can open.
   */
  delivery?: DeliveryOutcome | undefined;
  /** Free-text stage while delivery runs, e.g. "Combining". */
  stage?: string | undefined;
};

/**
 * Builds the download plan for a chosen variant.
 *
 * A DASH "1080p" pick is video-only: its audio is a separate Representation, so
 * the plan carries both tracks and the mux step (M4) puts them back together.
 * Passing only the video track would produce a silent file.
 */
export function planTracks(item: ResolvedItem, variant: Variant): TrackPlan[] {
  const tracks: TrackPlan[] = [toTrack(variant)];

  if (variant.contentType === 'video') {
    // Best available audio: highest bandwidth, since audio tracks are small and
    // the user did not ask to economise on them.
    const audio = item.variants
      .filter((candidate) => candidate.contentType === 'audio')
      .toSorted((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0];
    if (audio) tracks.push(toTrack(audio));
  }

  return tracks;
}

function toTrack(variant: Variant): TrackPlan {
  return {
    trackId: `${variant.contentType}-${variant.id}`,
    contentType: variant.contentType,
    initSegment: variant.initSegment,
    // A 'lazy' variant must be resolved before it gets here; the caller is
    // responsible for that, and an empty plan is caught by `startJob`.
    segments: Array.isArray(variant.segments) ? variant.segments : [],
  };
}

export function jobFor(item: ResolvedItem, variant: Variant, now: number): Job {
  if (item.protection.protected) {
    // Belt and braces. The UI never offers a download for protected content,
    // and this makes a mistake there fail loudly rather than start a download.
    throw new Error('Protected content cannot be downloaded.');
  }

  const tracks = planTracks(item, variant);
  if (tracks.every((track) => track.segments.length === 0)) {
    throw new Error('That variant has no segments to download.');
  }

  return createJob({
    id: stableId(item.id, variant.id, now),
    title: item.title ?? 'download',
    pageUrl: item.pageUrl,
    requestContext: item.requestContext,
    createdAt: now,
    tracks,
  });
}

/**
 * Fetches one segment, replaying the captured request context.
 *
 * Same limitation as the manifest fetcher: `Referer` and `Origin` are forbidden
 * header names, so `fetch` drops them. Cookies ride along via
 * `credentials: 'include'`, and custom auth headers are replayed.
 */
export async function fetchSegment(request: {
  url: string;
  byteRange: { offset: number; length: number } | null;
  context: RequestContext;
  signal: AbortSignal;
}): Promise<Uint8Array<ArrayBuffer>> {
  const headers: Record<string, string> = { ...request.context.extraHeaders };
  if (request.byteRange) {
    const { offset, length } = request.byteRange;
    // HTTP ranges are inclusive on both ends.
    headers['Range'] = `bytes=${offset}-${offset + length - 1}`;
  }

  const response = await fetch(request.url, {
    credentials: 'include',
    headers,
    signal: request.signal,
    redirect: 'follow',
  });

  const failure = classifyStatus(response.status);
  if (failure) throw failure;

  return new Uint8Array(await response.arrayBuffer());
}

/** Progress snapshot for a job that is not currently running. */
export async function readProgress(job: Job, store: SegmentStore): Promise<JobRecord['progress']> {
  let completed = 0;
  for (const track of job.tracks) {
    completed += (await store.list(job.id, track.trackId)).length;
  }
  return { completed, total: totalSegments(job), bytes: await store.size(job.id) };
}

/**
 * Owns every job's lifecycle. One instance lives in the background worker.
 *
 * Jobs are persisted to `storage.local` (not `storage.session`) because a
 * download should outlive a browser restart — unlike detection state, which
 * should not.
 */
export class JobManager {
  readonly #store: SegmentStore;
  readonly #jobs = new Map<string, JobRecord>();
  readonly #running = new Map<string, DownloadScheduler>();
  #onChange: (() => void) | null = null;

  constructor(store: SegmentStore) {
    this.#store = store;
  }

  onChange(listener: () => void): void {
    this.#onChange = listener;
  }

  list(): JobRecord[] {
    return [...this.#jobs.values()].toSorted((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): JobRecord | undefined {
    return this.#jobs.get(id);
  }

  /**
   * Reloads jobs from storage. Anything left `running` was interrupted by the
   * worker dying, so it comes back as `paused` rather than being trusted —
   * actual progress is re-read from the store, which is the source of truth.
   */
  async restore(): Promise<void> {
    let stored: Record<string, Job> = {};
    try {
      const raw = await browser.storage.local.get(JOBS_KEY);
      stored = (raw[JOBS_KEY] as Record<string, Job> | undefined) ?? {};
    } catch (error) {
      console.warn('[sluice] could not restore jobs', error);
      return;
    }

    for (const job of Object.values(stored)) {
      const state = job.state === 'running' ? 'paused' : job.state;
      this.#jobs.set(job.id, {
        ...job,
        state,
        progress: await readProgress(job, this.#store),
      });
    }

    // A job record that lost its segments (storage cleared) is not resumable.
    await this.#collectOrphans();
    this.#changed();
  }

  /** Deletes staged segments belonging to no known job. */
  async #collectOrphans(): Promise<void> {
    for (const id of await this.#store.jobs()) {
      if (!this.#jobs.has(id)) await this.#store.remove(id);
    }
  }

  async #persist(): Promise<void> {
    const record: Record<string, Job> = {};
    for (const [id, job] of this.#jobs) {
      // `progress` is derived from the store, and `stage` is momentary. Neither
      // is persisted: they would be second copies of facts held elsewhere.
      const { progress: _progress, stage: _stage, ...rest } = job;
      record[id] = rest;
    }
    try {
      await browser.storage.local.set({ [JOBS_KEY]: record });
    } catch (error) {
      console.warn('[sluice] could not persist jobs', error);
    }
  }

  #changed(): void {
    this.#onChange?.();
  }

  #update(job: Job, progress?: Partial<JobRecord['progress']>): void {
    const existing = this.#jobs.get(job.id);
    this.#jobs.set(job.id, {
      ...job,
      progress: {
        completed: progress?.completed ?? existing?.progress.completed ?? 0,
        total: progress?.total ?? existing?.progress.total ?? totalSegments(job),
        bytes: progress?.bytes ?? existing?.progress.bytes ?? 0,
      },
    });
    this.#changed();
  }

  /** Queues a job and starts it. */
  async start(job: Job, options: { concurrency?: number } = {}): Promise<JobRecord> {
    this.#update(job, { completed: 0, total: totalSegments(job), bytes: 0 });
    await this.#persist();
    void this.#run(job, options);
    return this.#jobs.get(job.id)!;
  }

  /** Restarts a paused or failed job; already-downloaded segments are kept. */
  async resume(id: string, options: { concurrency?: number } = {}): Promise<void> {
    const job = this.#jobs.get(id);
    if (!job || this.#running.has(id)) return;
    if (job.state === 'completed' || job.state === 'cancelled') return;
    void this.#run({ ...job, state: 'queued', error: null }, options);
  }

  async #run(job: Job, options: { concurrency?: number }): Promise<void> {
    // An explicit override wins; otherwise the user's setting decides.
    const concurrency = options.concurrency ?? (await loadSettings()).concurrency;

    const scheduler = new DownloadScheduler(this.#store, fetchSegment, {
      concurrency,
      onProgress: (progress: Progress) => {
        const current = this.#jobs.get(progress.jobId);
        if (!current) return;
        this.#update(
          { ...current, state: progress.state },
          {
            completed: progress.completedSegments,
            total: progress.totalSegments,
            bytes: progress.bytesWritten,
          },
        );
      },
      onPersist: async () => {
        await this.#persist();
      },
    });

    this.#running.set(job.id, scheduler);
    try {
      const finished = await scheduler.run(job);
      this.#update(finished);

      // Downloading every segment is not the same as producing a file. The job
      // stays 'running' through delivery so the queue keeps showing progress
      // rather than claiming success while the mux is still going.
      if (finished.state === 'completed') {
        await this.#deliver(finished);
      }
    } catch (error) {
      // The scheduler resolves rather than rejecting for expected failures, so
      // reaching here means something genuinely unexpected went wrong.
      this.#update({
        ...job,
        state: 'failed',
        error: { code: 'RETRIES_EXHAUSTED', message: String(error) },
      });
    } finally {
      this.#running.delete(job.id);
      await this.#persist();
    }
  }

  /**
   * Produces the final file. Delivery failing is not the download failing: the
   * segments are still on disk, so the job is left resumable and the reason is
   * shown, rather than the work being thrown away.
   */
  async #deliver(job: Job): Promise<void> {
    const record = this.#jobs.get(job.id);
    this.#jobs.set(job.id, {
      ...(record ?? { ...job, progress: { completed: 0, total: 0, bytes: 0 } }),
      ...job,
      state: 'running',
      stage: 'Preparing',
      progress: record?.progress ?? { completed: 0, total: 0, bytes: 0 },
    });
    this.#changed();

    let outcome: DeliveryOutcome;
    try {
      outcome = await deliver(job, (stage) => {
        const current = this.#jobs.get(job.id);
        if (!current) return;
        this.#jobs.set(job.id, { ...current, stage });
        this.#changed();
      });
    } catch (error) {
      outcome = {
        kind: 'blocked',
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    const current = this.#jobs.get(job.id);
    if (!current) return;

    this.#jobs.set(job.id, {
      ...current,
      state: outcome.kind === 'blocked' ? 'failed' : 'completed',
      stage: undefined,
      delivery: outcome,
      error:
        outcome.kind === 'blocked' ? { code: 'RETRIES_EXHAUSTED', message: outcome.reason } : null,
    });
    this.#changed();

    // Only discard the staged segments once there is a file to show for them.
    if (outcome.kind !== 'blocked') await this.#store.remove(job.id);
    await this.#persist();
  }

  /** Re-runs delivery for a job whose segments are already downloaded. */
  async retryDelivery(id: string): Promise<void> {
    const job = this.#jobs.get(id);
    if (!job || this.#running.has(id)) return;
    await this.#deliver(job);
  }

  /** Stops a job and discards its staged segments — PLAN M3 acceptance. */
  async cancel(id: string): Promise<void> {
    this.#running.get(id)?.cancel();
    this.#running.delete(id);

    const job = this.#jobs.get(id);
    if (job) this.#update({ ...job, state: 'cancelled' }, { completed: 0, bytes: 0 });
    await this.#store.remove(id);
    await this.#persist();
  }

  /** Forgets a terminal job entirely, including anything left on disk. */
  async remove(id: string): Promise<void> {
    const job = this.#jobs.get(id);
    if (job && !isTerminal(job.state)) this.#running.get(id)?.cancel();
    this.#running.delete(id);
    this.#jobs.delete(id);
    await this.#store.remove(id);
    await this.#persist();
    this.#changed();
  }

  /** Resumes everything interrupted by the worker dying. */
  async resumeInterrupted(options: { concurrency?: number } = {}): Promise<string[]> {
    const resumed: string[] = [];
    for (const job of this.list()) {
      if (job.state !== 'paused') continue;
      if (job.progress.completed >= job.progress.total && job.progress.total > 0) continue;
      resumed.push(job.id);
      await this.resume(job.id, options);
    }
    return resumed;
  }
}
