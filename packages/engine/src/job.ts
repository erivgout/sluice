// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The serializable download job — PLAN §5.6.
 *
 * A job must survive the service worker being evicted mid-download, so
 * everything needed to resume is plain JSON: no class instances, no closures, no
 * handles. What is deliberately *not* in here is which segments have completed —
 * that is read back from the segment store, which is the source of truth (see
 * store.ts). Persisting a parallel list of completed sequences would be a second
 * copy of the same fact, free to drift from the first.
 */
import type { ContentType, RequestContext, Segment } from '@sluice/manifests';
import type { ErrorCode } from './errors';

export type JobState =
  | 'queued'
  | 'running'
  /** Stopped, but the staged segments are kept so it can be resumed. */
  | 'paused'
  /** Every segment is on disk. Muxing is a separate step (M4). */
  | 'completed'
  | 'failed'
  | 'cancelled';

/** One downloadable stream. A DASH pick usually produces two of these. */
export type TrackPlan = {
  /** Unique within the job, and used as the on-disk directory name. */
  trackId: string;
  contentType: ContentType;
  /** `EXT-X-MAP` / DASH `<Initialization>`, stored at sequence -1. */
  initSegment: Segment | null;
  segments: Segment[];
};

export type JobError = {
  code: ErrorCode;
  message: string;
  /** Which track and segment failed, when the failure was segment-specific. */
  trackId?: string;
  sequence?: number;
};

export type Job = {
  id: string;
  createdAt: number;
  state: JobState;
  /** Best-effort display name; also the basis for the output filename in M5. */
  title: string;
  /** Pre-expanded filename base captured when the user starts the job. */
  outputName?: string;
  /** Optional companion-app output directory captured with the job. */
  outputDirectory?: string;
  /**
   * A progressive HTTP file is streamed by the browser download manager rather
   * than buffered as one enormous synthetic segment.
   */
  directDownload?: {
    url: string;
    extension: string;
    expectedBytes: number | null;
  };
  /** A site extractor handled by the native companion (currently YouTube). */
  externalDownload?: {
    provider: 'youtube';
    url: string;
  };
  pageUrl: string;
  /** Replayed on every segment fetch — PLAN §5.2. */
  requestContext: RequestContext;
  tracks: TrackPlan[];
  error: JobError | null;
};

export type Progress = {
  jobId: string;
  state: JobState;
  completedSegments: number;
  totalSegments: number;
  /**
   * Completed over total *segments*, 0–1.
   *
   * Deliberately not byte-accurate: HLS does not publish segment sizes up front,
   * so a byte percentage would be a guess dressed up as a measurement
   * (PLAN §5.6). Segment counts are a fact.
   */
  fraction: number;
  /** Bytes actually written so far, which is a real number and worth showing. */
  bytesWritten: number;
};

/** Total segments across every track, counting init segments. */
export function totalSegments(job: Job): number {
  return job.tracks.reduce(
    (sum, track) => sum + track.segments.length + (track.initSegment ? 1 : 0),
    0,
  );
}

/** A job is finished when it can no longer make progress on its own. */
export function isTerminal(state: JobState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

/**
 * Builds a job from chosen variants. `variants` is what the user picked: one for
 * progressive or muxed HLS, two (video + audio) for DASH.
 */
export function createJob(input: {
  id: string;
  title: string;
  outputName?: string;
  outputDirectory?: string;
  directDownload?: Job['directDownload'];
  externalDownload?: Job['externalDownload'];
  pageUrl: string;
  requestContext: RequestContext;
  createdAt: number;
  tracks: TrackPlan[];
}): Job {
  if (input.tracks.length === 0) {
    throw new Error('A job needs at least one track.');
  }
  const ids = new Set(input.tracks.map((track) => track.trackId));
  if (ids.size !== input.tracks.length) {
    // Track ids are directory names; a collision would interleave two streams
    // into one folder and silently corrupt the output.
    throw new Error('Track ids must be unique within a job.');
  }

  return {
    id: input.id,
    createdAt: input.createdAt,
    state: 'queued',
    title: input.title,
    ...(input.outputName === undefined ? {} : { outputName: input.outputName }),
    ...(input.outputDirectory === undefined ? {} : { outputDirectory: input.outputDirectory }),
    ...(input.directDownload === undefined ? {} : { directDownload: input.directDownload }),
    ...(input.externalDownload === undefined ? {} : { externalDownload: input.externalDownload }),
    pageUrl: input.pageUrl,
    requestContext: input.requestContext,
    tracks: input.tracks,
    error: null,
  };
}
