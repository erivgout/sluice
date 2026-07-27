// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The last mile: staged segments in OPFS become a file the user can open.
 *
 * This is the only module that touches `chrome.downloads`, `chrome.offscreen`
 * and native messaging together. The branching logic it depends on lives in
 * finalize.ts and is pure; what is here is the plumbing, which cannot be tested
 * outside a browser and is therefore kept as thin and obvious as possible.
 */
import type { Browser } from 'wxt/browser';
import type { Job, TrackPlan } from '@sluice/engine';
import { SafeFilename } from './filename';
import {
  STAGING_DIR,
  chooseStrategy,
  formatOf,
  mimeTypeFor,
  stagingExtension,
  stagingPath,
} from './finalize';
import type { Strategy, TrackShape } from './finalize';
import type { OffscreenRequest, OffscreenResponse } from './offscreen-messages';
import { probeHost, runMux } from './native';
import type { MuxInput } from './native';

const OFFSCREEN_PATH = 'offscreen.html';

export type DeliveryOutcome =
  | { kind: 'muxed'; outputPath: string; bytes: number }
  | { kind: 'saved'; downloadId: number; filename: string }
  | { kind: 'blocked'; reason: string };

export type DeliveryProgress = (stage: string, percent: number | null) => void;

/** Describes a job's tracks in the terms `chooseStrategy` needs. */
export function shapeOf(job: Job): TrackShape[] {
  return job.tracks.map((track): TrackShape => {
    const urls = track.segments.map((segment) => segment.url);
    return {
      trackId: track.trackId,
      contentType: track.contentType,
      format: formatOf(urls, track.initSegment !== null),
      hasInit: track.initSegment !== null,
    };
  });
}

/**
 * Finishes a completed download.
 *
 * Never produces a file it knows to be broken: when neither a direct save nor a
 * mux can yield something playable, it returns `blocked` with the reason, and
 * the staged segments are left alone so the user can install the host and retry.
 */
export async function deliver(job: Job, onProgress?: DeliveryProgress): Promise<DeliveryOutcome> {
  const shapes = shapeOf(job);
  const host = await probeHost();
  const hostUsable = host.available && host.ffmpeg.found;

  const strategy = chooseStrategy(shapes, hostUsable);

  if (strategy.kind === 'needs-host') {
    return { kind: 'blocked', reason: blockedReason(strategy, host) };
  }
  if (strategy.kind === 'concat') {
    return concatAndSave(job, shapes, strategy, onProgress);
  }
  return stageAndMux(job, shapes, onProgress);
}

function blockedReason(
  strategy: Extract<Strategy, { kind: 'needs-host' }>,
  host: Awaited<ReturnType<typeof probeHost>>,
): string {
  if (!host.available) return `${strategy.reason} (${host.reason})`;
  if (!host.ffmpeg.found) {
    // The distinction matters: "install the companion app" is the wrong advice
    // when the companion app is installed and ffmpeg is what is missing.
    return `${strategy.reason} The companion app is installed, but ${host.ffmpeg.reason ?? 'ffmpeg was not found'}.`;
  }
  return strategy.reason;
}

// --- Concatenate in the browser (the no-host path) --------------------------

async function concatAndSave(
  job: Job,
  shapes: TrackShape[],
  strategy: Extract<Strategy, { kind: 'concat' }>,
  onProgress?: DeliveryProgress,
): Promise<DeliveryOutcome> {
  const track = job.tracks[0];
  const shape = shapes[0];
  if (!track || !shape) return { kind: 'blocked', reason: 'This download produced no tracks.' };

  onProgress?.('Assembling', null);
  const handle = `${job.id}-${track.trackId}-final`;
  const assembled = await assemble(
    job.id,
    track.trackId,
    mimeTypeFor(shape.format, shape.contentType),
    handle,
  );
  if (!assembled.ok) return { kind: 'blocked', reason: assembled.message };

  const filename = SafeFilename(job.outputName ?? job.title, strategy.extension);
  try {
    onProgress?.('Saving', null);
    const downloadId = await startDownload(assembled.url, filename);
    await waitForDownload(downloadId);
    return { kind: 'saved', downloadId, filename };
  } finally {
    await release(handle);
  }
}

// --- Stage to disk, then mux (the native-host path) -------------------------

async function stageAndMux(
  job: Job,
  shapes: TrackShape[],
  onProgress?: DeliveryProgress,
): Promise<DeliveryOutcome> {
  const staged: { downloadId: number; path: string; kind: MuxInput['kind'] }[] = [];
  const handles: string[] = [];

  try {
    for (const [index, track] of job.tracks.entries()) {
      const shape = shapes[index]!;
      onProgress?.(`Staging ${index + 1} of ${job.tracks.length}`, null);

      const handle = `${job.id}-${track.trackId}`;
      handles.push(handle);
      const assembled = await assemble(
        job.id,
        track.trackId,
        mimeTypeFor(shape.format, shape.contentType),
        handle,
      );
      if (!assembled.ok) return { kind: 'blocked', reason: assembled.message };

      const relative = stagingPath(
        job.id,
        track.trackId,
        stagingExtension(shape.format, shape.contentType),
      );
      const downloadId = await startDownload(assembled.url, relative);
      // The host needs a real path, and only the browser knows where the file
      // actually landed — it may have de-duplicated the name.
      const path = await waitForDownload(downloadId);
      staged.push({ downloadId, path, kind: muxKindOf(track) });
    }

    onProgress?.('Combining', 0);
    const result = await runMux(
      {
        jobId: job.id,
        inputs: staged.map(({ path, kind }) => ({ path, kind })),
        container: 'mp4',
        outputPath: await outputPathFor(job, staged[0]!.path),
        durationSec: durationOf(job),
        // The host removes the staged inputs only if the mux succeeds.
        deleteInputs: true,
      },
      (percent) => onProgress?.('Combining', percent),
    );

    if (!result.ok) {
      return {
        kind: 'blocked',
        reason: `${result.message}${result.detail ? ` — ${result.detail}` : ''}`,
      };
    }

    // The files are gone; drop the browser's download entries too so the user's
    // download list is not littered with staging artefacts.
    await Promise.all(staged.map(({ downloadId }) => eraseDownload(downloadId)));
    return { kind: 'muxed', outputPath: result.outputPath, bytes: result.bytes };
  } finally {
    await Promise.all(handles.map((handle) => release(handle)));
  }
}

function muxKindOf(track: TrackPlan): MuxInput['kind'] {
  return track.contentType === 'video' || track.contentType === 'audio'
    ? track.contentType
    : 'muxed';
}

function durationOf(job: Job): number {
  const seconds = job.tracks[0]?.segments.reduce(
    (sum, segment) => sum + (segment.durationSec ?? 0),
    0,
  );
  return seconds && seconds > 0 ? seconds : 0;
}

/**
 * The final output path, derived from where the browser put the staging files.
 *
 * Asking the browser rather than guessing the Downloads directory is what keeps
 * this working when the user has moved it — and the host will refuse anything
 * outside its allow-list anyway, so a guess would simply fail.
 */
async function outputPathFor(job: Job, stagedPath: string): Promise<string> {
  const filename = SafeFilename(job.outputName ?? job.title, 'mp4');
  const configured = job.outputDirectory?.trim();
  if (configured) {
    const separator = configured.includes('\\') ? '\\' : '/';
    return `${configured.replace(/[/\\]+$/, '')}${separator}${filename}`;
  }

  const separator = stagedPath.includes('\\') ? '\\' : '/';
  const parts = stagedPath.split(separator);
  // Drop the filename and the staging directory to get the downloads root.
  parts.pop();
  if (parts.at(-1) === STAGING_DIR) parts.pop();
  return [...parts, filename].join(separator);
}

// --- Browser plumbing -------------------------------------------------------

let offscreenReady: Promise<void> | null = null;

/**
 * Ensures the offscreen document exists.
 *
 * Firefox has no `offscreen` API, but its MV3 background runs in a document
 * context that already has `URL.createObjectURL`, so there is nothing to create.
 */
async function ensureOffscreen(): Promise<void> {
  // Typed structurally: `offscreen` is Chromium-only, so it is absent from the
  // cross-browser type surface WXT exposes.
  const offscreen = (
    browser as unknown as {
      offscreen?: {
        createDocument(options: {
          url: string;
          reasons: string[];
          justification: string;
        }): Promise<void>;
      };
    }
  ).offscreen;
  if (!offscreen) return;

  offscreenReady ??= (async () => {
    try {
      await offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['BLOBS'],
        justification: 'Concatenate downloaded media segments into a single file.',
      });
    } catch (error) {
      // Already existing is the common case and is not a problem.
      if (!/single offscreen|already/i.test(String(error))) {
        offscreenReady = null;
        throw error;
      }
    }
  })();

  return offscreenReady;
}

async function assemble(
  jobId: string,
  trackId: string,
  mimeType: string,
  handle: string,
): Promise<{ ok: true; url: string; bytes: number } | { ok: false; message: string }> {
  await ensureOffscreen();

  const request: OffscreenRequest = {
    target: 'offscreen',
    kind: 'assemble',
    jobId,
    trackId,
    mimeType,
    handle,
  };
  const response = (await browser.runtime.sendMessage(request)) as OffscreenResponse | undefined;

  if (!response) return { ok: false, message: 'The assembler did not respond.' };
  return response.ok ? response : { ok: false, message: response.message };
}

async function release(handle: string): Promise<void> {
  try {
    const request: OffscreenRequest = { target: 'offscreen', kind: 'release', handle };
    await browser.runtime.sendMessage(request);
  } catch {
    // The document may already be gone; the URL dies with it either way.
  }
}

function startDownload(url: string, filename: string): Promise<number> {
  return browser.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false });
}

/** Resolves with the absolute path once the download completes. */
function waitForDownload(downloadId: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const finish = async () => {
      const [item] = await browser.downloads.search({ id: downloadId });
      if (!item) {
        reject(new Error('The staged file disappeared before it could be used.'));
        return;
      }
      if (item.state === 'interrupted') {
        reject(new Error(`Saving the file failed: ${item.error ?? 'interrupted'}`));
        return;
      }
      if (item.state === 'complete') {
        browser.downloads.onChanged.removeListener(onChanged);
        resolve(item.filename);
      }
    };

    const onChanged = (delta: Browser.downloads.DownloadDelta) => {
      if (delta.id !== downloadId) return;
      if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
        void finish();
      }
    };

    browser.downloads.onChanged.addListener(onChanged);
    // A small download can finish before the listener is attached.
    void finish();
  });
}

async function eraseDownload(downloadId: number): Promise<void> {
  try {
    await browser.downloads.erase({ id: downloadId });
  } catch {
    // Cosmetic only.
  }
}
