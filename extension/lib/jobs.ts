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
  DownloadError,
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
import { SafeFilename } from './filename';
import { fetchWithRequestContext } from './http';
import type { FrameFetchRequest, FrameFetchResponse } from './messages';
import { probeHost, runURLDownload } from './native';
import { companionAudioVariant } from './resolve';
import type { ResolvedItem } from './resolve';
import { DEFAULT_SETTINGS, applyTemplate, loadSettings } from './settings';
import type { Settings } from './settings';

/** `chrome.storage.local` key holding every known job, by id. */
export const JOBS_KEY = 'jobs';

export type JobRecord = Job & {
  /** Cached so the queue can render without re-reading the store. */
  progress: { completed: number; total: number; bytes: number; totalBytes?: number };
  /** Browser download manager handle for a progressive HTTP file. */
  directDownloadId?: number;
  /**
   * Set once every segment is downloaded and the file has been produced — or
   * could not be. A job is not finished when its segments are; it is finished
   * when there is something the user can open.
   */
  delivery?: DeliveryOutcome | undefined;
  /** Free-text stage while delivery runs, e.g. "Combining". */
  stage?: string | undefined;
};

type StoredJob = Job & {
  directDownloadId?: number;
  delivery?: DeliveryOutcome | undefined;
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

  const audio = companionAudioVariant(item, variant);
  // Still 'lazy' means its playlist was never fetched. Planning it anyway
  // stages a zero-byte file, and ffmpeg refuses the whole mux over it — the
  // user is left with the video and the audio as two separate downloads.
  if (audio && Array.isArray(audio.segments)) tracks.push(toTrack(audio));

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

export function jobFor(
  item: ResolvedItem,
  variant: Variant,
  now: number,
  settings: Settings = DEFAULT_SETTINGS,
): Job {
  if (item.protection.protected) {
    // Belt and braces. The UI never offers a download for protected content,
    // and this makes a mistake there fail loudly rather than start a download.
    throw new Error('Protected content cannot be downloaded.');
  }

  const tracks = planTracks(item, variant);
  if (!item.externalDownload && tracks.every((track) => track.segments.length === 0)) {
    throw new Error('That variant has no segments to download.');
  }

  const title = item.title ?? 'download';
  const directDownload = item.directDownload
    ? {
        url: item.directDownload.url,
        extension: extensionFor(item.directDownload.url, item.directDownload.contentType),
        expectedBytes: item.directDownload.expectedBytes,
      }
    : undefined;
  return createJob({
    id: stableId(item.id, variant.id, now),
    title,
    outputName: applyTemplate(settings.filenameTemplate, {
      title,
      height: variant.height,
      date: new Date(now),
    }),
    outputDirectory: settings.outputDirectory,
    directDownload,
    externalDownload: item.externalDownload,
    pageUrl: item.pageUrl,
    requestContext: item.requestContext,
    createdAt: now,
    tracks,
  });
}

function extensionFor(url: string, contentType: string | null): string {
  const mime = contentType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const byMime: Record<string, string> = {
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/x-matroska': 'mkv',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg',
    'audio/webm': 'webm',
  };
  if (byMime[mime]) return byMime[mime];

  try {
    const match = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match?.[1]) return match[1].toLowerCase();
  } catch {
    // A malformed URL will fail when the browser download is started.
  }
  return 'mp4';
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

  const fromPage = await fetchSegmentFromPage(request.url, request.context, headers);
  if ('bytes' in fromPage) return fromPage.bytes;

  const response = await fetchWithRequestContext(request.url, request.context, {
    headers,
    signal: request.signal,
  });

  const failure = classifyStatus(response.status);
  // On a CDN that signs every request, the background replay cannot succeed
  // where the player frame was unavailable — reporting only the status hides
  // the fact that the request that mattered was never made.
  if (failure) throw alsoExplaining(failure, fromPage.unavailable);

  return new Uint8Array(await response.arrayBuffer());
}

type PageFetch = { bytes: Uint8Array<ArrayBuffer> } | { unavailable: string };

async function fetchSegmentFromPage(
  url: string,
  context: RequestContext,
  headers: Record<string, string>,
): Promise<PageFetch> {
  if (context.tabId === undefined || context.frameId === undefined) {
    return { unavailable: 'this download is not attached to a page frame' };
  }

  const request: FrameFetchRequest = {
    type: 'fetch-media-bytes',
    url,
    headers,
  };
  let response: FrameFetchResponse;
  try {
    response = (await browser.tabs.sendMessage(context.tabId, request, {
      frameId: context.frameId,
    })) as FrameFetchResponse;
  } catch (error) {
    // The frame may have navigated, or an older loaded build may not contain
    // the bridge. The existing request-context replay remains the fallback.
    return { unavailable: describeBridgeFailure(error) };
  }
  if (typeof response?.error === 'string') {
    throw new Error(`Page media request failed: ${response.error}`);
  }
  if (!response?.ok || typeof response.base64 !== 'string') {
    return { unavailable: 'the player frame did not answer' };
  }
  return { bytes: base64ToBytes(response.base64) };
}

/**
 * Reloading the extension orphans the content scripts already in a page: they
 * keep running but can no longer be messaged. Nothing about that is obvious
 * from the CDN's reply, so name it and say what fixes it.
 */
function describeBridgeFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/receiving end does not exist|establish connection|context invalidated/i.test(raw)) {
    return 'the page is not connected to Sluice — reload the page, then start the download again';
  }
  return raw.trim() === '' ? 'the player frame could not be reached' : raw;
}

/** Keeps an engine error's classification while adding what else went wrong. */
function alsoExplaining(failure: DownloadError, detail: string): DownloadError {
  return new DownloadError(
    failure.code,
    `${failure.message} Sent from the worker because ${detail}.`,
    {
      retryable: failure.retryable,
      ...(failure.status === undefined ? {} : { status: failure.status }),
      cause: failure,
    },
  );
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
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
  readonly #directMonitors = new Map<string, ReturnType<typeof setInterval>>();
  readonly #externalRunning = new Map<string, AbortController>();
  #downloadListenerAttached = false;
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
    let stored: Record<string, StoredJob> = {};
    const activeDirectJobs: string[] = [];
    try {
      const raw = await browser.storage.local.get(JOBS_KEY);
      stored = (raw[JOBS_KEY] as Record<string, StoredJob> | undefined) ?? {};
    } catch (error) {
      console.warn('[sluice] could not restore jobs', error);
      return;
    }

    for (const job of Object.values(stored)) {
      const isManagedDownload =
        job.directDownload !== undefined && job.directDownloadId !== undefined;
      const state = job.state === 'running' && !isManagedDownload ? 'paused' : job.state;
      this.#jobs.set(job.id, {
        ...job,
        state,
        progress: job.externalDownload
          ? { completed: state === 'completed' ? 100 : 0, total: 100, bytes: 0 }
          : job.directDownload
            ? {
                completed: state === 'completed' ? 1 : 0,
                total: 1,
                bytes:
                  state === 'completed' && job.directDownload.expectedBytes !== null
                    ? job.directDownload.expectedBytes
                    : 0,
                ...(job.directDownload.expectedBytes === null
                  ? {}
                  : { totalBytes: job.directDownload.expectedBytes }),
              }
            : await readProgress(job, this.#store),
      });

      if (isManagedDownload && (state === 'running' || state === 'queued')) {
        activeDirectJobs.push(job.id);
      }
    }

    // Populate the complete map before any refresh can persist it. Otherwise a
    // fast completed download could overwrite storage with only the jobs that
    // happened to precede it in the restore loop.
    for (const id of activeDirectJobs) {
      this.#monitorDirect(id);
      await this.#refreshDirect(id);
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
    const record: Record<string, StoredJob> = {};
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
    const nextProgress: JobRecord['progress'] = {
      completed: progress?.completed ?? existing?.progress.completed ?? 0,
      total: progress?.total ?? existing?.progress.total ?? totalSegments(job),
      bytes: progress?.bytes ?? existing?.progress.bytes ?? 0,
    };
    const totalBytes = progress?.totalBytes ?? existing?.progress.totalBytes;
    if (totalBytes !== undefined) nextProgress.totalBytes = totalBytes;

    this.#jobs.set(job.id, {
      ...existing,
      ...job,
      progress: nextProgress,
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

  /** Streams a progressive file through Chromium instead of buffering it in RAM. */
  async startDirect(job: Job): Promise<JobRecord> {
    if (!job.directDownload) return this.start(job);

    const totalBytes = job.directDownload.expectedBytes ?? undefined;
    this.#update(
      { ...job, state: 'running', error: null },
      {
        completed: 0,
        total: 1,
        bytes: 0,
        ...(totalBytes === undefined ? {} : { totalBytes }),
      },
    );

    try {
      const filename = SafeFilename(job.outputName ?? job.title, job.directDownload.extension);
      const downloadId = await browser.downloads.download({
        url: job.directDownload.url,
        filename,
        conflictAction: 'uniquify',
        saveAs: false,
      });
      const current = this.#jobs.get(job.id)!;
      this.#jobs.set(job.id, { ...current, directDownloadId: downloadId });
      this.#monitorDirect(job.id);
      await this.#persist();
      await this.#refreshDirect(job.id);
    } catch (error) {
      this.#update({
        ...job,
        state: 'failed',
        error: {
          code: 'RETRIES_EXHAUSTED',
          message: `The browser could not start this download: ${String(error)}`,
        },
      });
      await this.#persist();
    }

    return this.#jobs.get(job.id)!;
  }

  async startExternal(job: Job): Promise<JobRecord> {
    if (!job.externalDownload) return this.start(job);
    this.#update({ ...job, state: 'running', error: null }, { completed: 0, total: 100, bytes: 0 });
    await this.#persist();
    void this.#runExternal(job);
    return this.#jobs.get(job.id)!;
  }

  async #runExternal(job: Job): Promise<void> {
    const controller = new AbortController();
    this.#externalRunning.set(job.id, controller);
    try {
      const status = await probeHost();
      if (!status.available) throw new Error(status.reason);
      if (!status.ytDlp.found) {
        throw new Error(status.ytDlp.reason ?? 'yt-dlp is unavailable in the companion app.');
      }
      if (!status.ffmpeg.found) {
        throw new Error(status.ffmpeg.reason ?? 'ffmpeg is unavailable in the companion app.');
      }

      const directory = job.outputDirectory?.trim() || status.outputRoots[0];
      if (!directory)
        throw new Error('The companion app did not provide a writable output folder.');
      const separator = directory.includes('\\') ? '\\' : '/';
      const outputPath = `${directory.replace(/[/\\]+$/, '')}${separator}${SafeFilename(
        job.outputName ?? job.title,
        'mp4',
      )}`;

      const result = await runURLDownload(
        {
          jobId: job.id,
          url: job.externalDownload!.url,
          outputPath,
          ...(job.requestContext.userAgent ? { userAgent: job.requestContext.userAgent } : {}),
        },
        (percent, speed) => {
          const current = this.#jobs.get(job.id);
          if (!current || percent === null) return;
          this.#update(
            { ...current, state: 'running' },
            { completed: Math.max(0, Math.min(100, percent)), total: 100 },
          );
          const refreshed = this.#jobs.get(job.id);
          if (refreshed) {
            this.#jobs.set(job.id, {
              ...refreshed,
              stage: speed ? `Downloading · ${speed}` : 'Downloading',
            });
            this.#changed();
          }
        },
        controller.signal,
      );

      const current = this.#jobs.get(job.id);
      if (!current || current.state === 'cancelled') return;
      if (!result.ok) {
        const detail = result.detail?.trim();
        throw new Error(detail ? `${result.message}\n${detail}` : result.message);
      }
      this.#jobs.set(job.id, {
        ...current,
        state: 'completed',
        stage: undefined,
        progress: { completed: 100, total: 100, bytes: result.bytes },
        delivery: { kind: 'muxed', outputPath: result.outputPath, bytes: result.bytes },
        error: null,
      });
      this.#changed();
    } catch (error) {
      const current = this.#jobs.get(job.id);
      if (current && current.state !== 'cancelled') {
        this.#jobs.set(job.id, {
          ...current,
          state: 'failed',
          stage: undefined,
          error: {
            code: 'RETRIES_EXHAUSTED',
            message: error instanceof Error ? error.message : String(error),
          },
        });
        this.#changed();
      }
    } finally {
      this.#externalRunning.delete(job.id);
      await this.#persist();
    }
  }

  /** Restarts a paused or failed job; already-downloaded segments are kept. */
  async resume(id: string, options: { concurrency?: number } = {}): Promise<void> {
    const job = this.#jobs.get(id);
    if (!job || this.#running.has(id) || this.#directMonitors.has(id)) return;
    if (job.state === 'completed' || job.state === 'cancelled') return;

    if (job.externalDownload) {
      await this.startExternal({ ...job, state: 'queued', error: null });
      return;
    }

    if (job.directDownload) {
      if (job.directDownloadId !== undefined) {
        try {
          await browser.downloads.resume(job.directDownloadId);
          this.#update({ ...job, state: 'running', error: null });
          this.#monitorDirect(id);
          await this.#refreshDirect(id);
          return;
        } catch {
          // Chromium may report a non-resumable interruption. Start a fresh
          // browser download in that case rather than sending it to OPFS.
        }
      }
      const {
        progress: _progress,
        delivery: _delivery,
        stage: _stage,
        directDownloadId: _directDownloadId,
        ...restartJob
      } = job;
      await this.startDirect({
        ...restartJob,
        state: 'queued',
        error: null,
      });
      return;
    }

    void this.#run({ ...job, state: 'queued', error: null }, options);
  }

  #monitorDirect(jobId: string): void {
    if (this.#directMonitors.has(jobId)) return;

    if (!this.#downloadListenerAttached) {
      browser.downloads.onChanged.addListener((delta) => {
        const job = this.list().find((candidate) => candidate.directDownloadId === delta.id);
        if (job) void this.#refreshDirect(job.id);
      });
      this.#downloadListenerAttached = true;
    }

    const timer = setInterval(() => {
      void this.#refreshDirect(jobId);
    }, 700);
    this.#directMonitors.set(jobId, timer);
  }

  #stopDirectMonitor(jobId: string): void {
    const timer = this.#directMonitors.get(jobId);
    if (timer !== undefined) clearInterval(timer);
    this.#directMonitors.delete(jobId);
  }

  async #refreshDirect(jobId: string): Promise<void> {
    const current = this.#jobs.get(jobId);
    if (!current || current.directDownloadId === undefined || !current.directDownload) return;
    if (isTerminal(current.state)) return;

    let item: Browser.downloads.DownloadItem | undefined;
    try {
      [item] = await browser.downloads.search({ id: current.directDownloadId });
    } catch (error) {
      console.warn('[sluice] could not read browser download progress', error);
      return;
    }

    if (!item) {
      this.#stopDirectMonitor(jobId);
      this.#jobs.set(jobId, {
        ...current,
        state: 'failed',
        error: {
          code: 'RETRIES_EXHAUSTED',
          message: 'The browser download disappeared before it completed.',
        },
      });
      await this.#persist();
      this.#changed();
      return;
    }

    const bytes = Math.max(0, item.bytesReceived);
    const reportedTotal = item.totalBytes > 0 ? item.totalBytes : null;
    const totalBytes = reportedTotal ?? current.directDownload.expectedBytes ?? undefined;
    const completed = item.state === 'complete' ? 1 : 0;
    const filename = SafeFilename(
      current.outputName ?? current.title,
      current.directDownload.extension,
    );
    const latest = this.#jobs.get(jobId);
    // `onChanged` and the polling timer can overlap. Never let an older
    // in-progress snapshot regress a job that another refresh just completed.
    if (!latest || isTerminal(latest.state)) return;
    const next: JobRecord = {
      ...latest,
      state:
        item.state === 'complete'
          ? 'completed'
          : item.state === 'interrupted'
            ? 'failed'
            : 'running',
      progress: {
        completed,
        total: 1,
        bytes,
        ...(totalBytes === undefined ? {} : { totalBytes }),
      },
      stage: item.state === 'in_progress' ? 'Downloading' : undefined,
      delivery:
        item.state === 'complete'
          ? { kind: 'saved', downloadId: latest.directDownloadId!, filename }
          : undefined,
      error:
        item.state === 'interrupted'
          ? {
              code: 'RETRIES_EXHAUSTED',
              message: `The browser download was interrupted: ${item.error ?? 'unknown error'}`,
            }
          : null,
    };
    this.#jobs.set(jobId, next);
    this.#changed();

    if (item.state === 'complete' || item.state === 'interrupted') {
      this.#stopDirectMonitor(jobId);
      await this.#persist();
    }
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
    this.#externalRunning.get(id)?.abort();
    this.#externalRunning.delete(id);

    const job = this.#jobs.get(id);
    if (job?.directDownloadId !== undefined) {
      this.#stopDirectMonitor(id);
      try {
        await browser.downloads.cancel(job.directDownloadId);
      } catch {
        // Already complete or interrupted.
      }
      try {
        await browser.downloads.removeFile(job.directDownloadId);
      } catch {
        // A cancelled partial file may already have been removed.
      }
      try {
        await browser.downloads.erase({ id: job.directDownloadId });
      } catch {
        // Cosmetic only.
      }
    }
    if (job) this.#update({ ...job, state: 'cancelled' }, { completed: 0, bytes: 0 });
    await this.#store.remove(id);
    await this.#persist();
  }

  /** Forgets a terminal job entirely, including anything left on disk. */
  async remove(id: string): Promise<void> {
    const job = this.#jobs.get(id);
    if (job && !isTerminal(job.state)) this.#running.get(id)?.cancel();
    this.#running.delete(id);
    this.#externalRunning.get(id)?.abort();
    this.#externalRunning.delete(id);
    this.#stopDirectMonitor(id);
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
      if (job.directDownload) continue;
      if (job.progress.completed >= job.progress.total && job.progress.total > 0) continue;
      resumed.push(job.id);
      await this.resume(job.id, options);
    }
    return resumed;
  }
}
