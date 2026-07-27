// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * M3 popup: detected media with real variants, plus a downloads queue.
 *
 * Manifests are fetched lazily — clicking a row is what triggers the parse, so
 * merely opening the popup does not fire a request per detected item.
 */
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { filenameOf, formatBytes } from '@/lib/detect';
import { t } from '@/lib/i18n';
import type { JobRecord } from '@/lib/jobs';
import type { Request, Response } from '@/lib/messages';
import { describeVariant, displayVariants } from '@/lib/resolve';
import type { ResolvedItem } from '@/lib/resolve';
import type { HostStatus } from '@/lib/native';
import type { DetectedMedia } from '@/lib/types';
import type { Variant } from '@sluice/manifests';

type Tab = 'media' | 'downloads';

type MediaState =
  | { status: 'loading' }
  | { status: 'ready'; items: DetectedMedia[] }
  | { status: 'error'; message: string };

const KIND_LABEL: Record<DetectedMedia['kind'], string> = {
  hls: 'HLS',
  dash: 'DASH',
  progressive: 'FILE',
  youtube: 'YT',
};

const KIND_DESCRIPTION: Record<DetectedMedia['kind'], string> = {
  hls: 'Adaptive HLS stream',
  dash: 'Adaptive DASH stream',
  progressive: 'Direct media file',
  youtube: 'YouTube video',
};

/** How often to re-poll while a download is in flight. */
const POLL_MS = 700;

async function send(request: Request): Promise<Response | undefined> {
  return (await browser.runtime.sendMessage(request)) as Response | undefined;
}

export function App() {
  const { version } = browser.runtime.getManifest();
  const [tab, setTab] = useState<Tab>('media');
  const [tabId, setTabId] = useState<number | null>(null);
  const [media, setMedia] = useState<MediaState>({ status: 'loading' });
  const [jobs, setJobs] = useState<JobRecord[]>([]);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
        if (typeof activeTab?.id !== 'number') throw new Error('No active tab.');

        const response = await send({ type: 'list-media', tabId: activeTab.id });
        if (cancelled) return;

        if (response?.type === 'media-list') {
          setTabId(activeTab.id);
          setMedia({ status: 'ready', items: response.items });
        } else {
          throw new Error(
            response?.type === 'error' ? response.message : 'The background worker did not reply.',
          );
        }
      } catch (error) {
        if (!cancelled) {
          setMedia({
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const refreshJobs = useCallback(async () => {
    const response = await send({ type: 'list-jobs' });
    if (response?.type === 'job-list') setJobs(response.jobs);
  }, []);

  const refreshMedia = useCallback(async () => {
    if (tabId === null) return;
    const response = await send({ type: 'list-media', tabId });
    if (response?.type === 'media-list') setMedia({ status: 'ready', items: response.items });
  }, [tabId]);

  // Poll only while something is actually moving, or while the queue is on
  // screen. The popup is short-lived, so this costs nothing once jobs settle.
  const active = jobs.some((job) => job.state === 'running' || job.state === 'queued');
  useEffect(() => {
    void refreshJobs();
    if (!active && tab !== 'downloads') return;

    const timer = setInterval(() => void refreshJobs(), POLL_MS);
    return () => clearInterval(timer);
  }, [refreshJobs, tab, active]);

  const activeCount = jobs.filter(
    (job) => job.state === 'running' || job.state === 'queued',
  ).length;

  return (
    <div class="flex max-h-[580px] min-h-[260px] flex-col">
      <header class="flex shrink-0 items-center gap-2 border-b border-white/10 px-4 py-3">
        <span class="size-2 rounded-full bg-accent" aria-hidden="true" />
        <h1 class="text-sm font-semibold tracking-tight">sluice</h1>
        <nav class="ml-3 flex gap-1" aria-label="Views">
          <TabButton active={tab === 'media'} onClick={() => setTab('media')}>
            Media
            {media.status === 'ready' && media.items.length > 0 && ` (${media.items.length})`}
          </TabButton>
          <TabButton active={tab === 'downloads'} onClick={() => setTab('downloads')}>
            Downloads{activeCount > 0 && ` (${activeCount})`}
          </TabButton>
        </nav>
        <span class="ml-auto text-[11px] tabular-nums text-ink-dim">v{version}</span>
      </header>

      {tab === 'media' ? (
        <MediaView
          state={media}
          tabId={tabId}
          onMediaChanged={refreshMedia}
          onStarted={refreshJobs}
          onSwitch={setTab}
        />
      ) : (
        <DownloadsView jobs={jobs} onChanged={refreshJobs} />
      )}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ComponentChildren;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      class={`rounded px-2 py-0.5 text-[11px] transition-colors ${
        active ? 'bg-white/10 text-ink' : 'text-ink-dim hover:bg-white/5'
      }`}
    >
      {children}
    </button>
  );
}

function Centered({ children }: { children: ComponentChildren }) {
  return (
    <main class="flex flex-1 flex-col items-center justify-center px-6 py-10 text-center">
      {children}
    </main>
  );
}

// --- Media -----------------------------------------------------------------

function MediaView({
  state,
  tabId,
  onMediaChanged,
  onStarted,
  onSwitch,
}: {
  state: MediaState;
  tabId: number | null;
  onMediaChanged: () => Promise<void>;
  onStarted: () => Promise<void>;
  onSwitch: (tab: Tab) => void;
}) {
  if (state.status === 'loading') return <Centered>Scanning this page…</Centered>;

  if (state.status === 'error') {
    return (
      <Centered>
        <p class="text-ink-dim">Couldn't reach the detector.</p>
        <p class="mt-1 text-[11px] text-ink-dim/70">{state.message}</p>
      </Centered>
    );
  }

  if (state.items.length === 0) {
    return (
      <Centered>
        <p class="text-ink-dim">{t('noMediaDetected', 'No media detected on this page.')}</p>
        <p class="mt-1 text-[11px] text-ink-dim/70">
          {t('noMediaHint', 'Detection watches network traffic — try starting playback.')}
        </p>
      </Centered>
    );
  }

  return (
    <ul class="min-h-0 flex-1 divide-y divide-white/5 overflow-y-auto">
      {state.items.map((item) => (
        <MediaRow
          key={item.id}
          item={item}
          tabId={tabId}
          onMediaChanged={onMediaChanged}
          onStarted={onStarted}
          onSwitch={onSwitch}
        />
      ))}
    </ul>
  );
}

type RowState =
  | { status: 'collapsed' }
  | { status: 'loading' }
  | { status: 'resolved'; item: ResolvedItem }
  | { status: 'error'; message: string };

function MediaRow({
  item,
  tabId,
  onMediaChanged,
  onStarted,
  onSwitch,
}: {
  item: DetectedMedia;
  tabId: number | null;
  onMediaChanged: () => Promise<void>;
  onStarted: () => Promise<void>;
  onSwitch: (tab: Tab) => void;
}) {
  const [row, setRow] = useState<RowState>({ status: 'collapsed' });
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const [starting, setStarting] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [startWarning, setStartWarning] = useState<{
    variant: Variant;
    message: string;
  } | null>(null);

  const toggle = useCallback(() => {
    if (row.status !== 'collapsed') {
      setRow({ status: 'collapsed' });
      return;
    }
    if (tabId === null) return;

    setRow({ status: 'loading' });
    void (async () => {
      const response = await send({ type: 'resolve-media', tabId, id: item.id });
      if (response?.type === 'media-resolved') {
        setRow({ status: 'resolved', item: response.item });
        await onMediaChanged();
      } else {
        setRow({
          status: 'error',
          message: response?.type === 'error' ? response.message : 'No reply from the worker.',
        });
      }
    })();
  }, [row.status, tabId, item.id, onMediaChanged]);

  const download = useCallback(
    async (variant: Variant, confirmedWithoutHost = false) => {
      if (tabId === null) return;
      setStarting(variant.id);
      setStartError(null);
      setStartWarning(null);

      const response = await send({
        type: 'start-download',
        tabId,
        id: item.id,
        variantId: variant.id,
        confirmedWithoutHost,
      });
      setStarting(null);

      if (response?.type === 'job-started') {
        await onStarted();
        onSwitch('downloads');
      } else if (response?.type === 'download-warning') {
        setStartWarning({ variant, message: response.message });
      } else {
        setStartError(response?.type === 'error' ? response.message : 'Could not start.');
      }
    },
    [tabId, item.id, onStarted, onSwitch],
  );

  const details = [
    item.contentLength !== null && item.contentLength > 0 ? formatBytes(item.contentLength) : null,
    friendlyContentType(item.contentType),
    item.source === 'dom' ? 'Found in player' : null,
  ].filter((value): value is string => value !== null);
  const thumbnail = item.thumbnailUrl && !thumbnailFailed ? item.thumbnailUrl : null;
  const title = readableTitle(item);

  return (
    <li>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={row.status === 'resolved'}
        class="flex w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-white/5"
      >
        <span class="relative flex h-14 w-24 shrink-0 items-center justify-center overflow-hidden rounded-md border border-white/10 bg-gradient-to-br from-white/10 to-black/20">
          {thumbnail ? (
            <img
              src={thumbnail}
              alt=""
              loading="lazy"
              class="size-full object-cover"
              onError={() => setThumbnailFailed(true)}
            />
          ) : (
            <span class="text-xl text-ink-dim/50" aria-hidden="true">
              ▶
            </span>
          )}
          <span class="absolute bottom-1 left-1 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wide text-accent">
            {KIND_LABEL[item.kind]}
          </span>
        </span>
        <span class="min-w-0 flex-1">
          <span class="line-clamp-2 block font-medium leading-4" title={title}>
            {title}
          </span>
          <span class="mt-1 block truncate text-[11px] text-ink-dim" title={item.url}>
            {sourceHost(item.url)} · {KIND_DESCRIPTION[item.kind]}
          </span>
          {details.length > 0 && (
            <span class="mt-1 block truncate text-[10px] text-ink-dim/70">
              {details.join(' · ')}
            </span>
          )}
        </span>
        <span
          class="mt-0.5 shrink-0 text-ink-dim"
          style={row.status === 'resolved' ? 'transform: rotate(90deg)' : ''}
          aria-hidden="true"
        >
          ›
        </span>
      </button>

      {row.status === 'loading' && (
        <p class="px-4 pb-3 text-[11px] text-ink-dim">Fetching the manifest…</p>
      )}
      {row.status === 'error' && <p class="px-4 pb-3 text-[11px] text-red-300">{row.message}</p>}
      {row.status === 'resolved' && (
        <VariantList
          item={row.item}
          starting={starting}
          error={startError}
          warning={startWarning}
          onDismissWarning={() => setStartWarning(null)}
          onDownload={download}
        />
      )}
    </li>
  );
}

function readableTitle(item: DetectedMedia): string {
  const sourceFilename = filenameOf(item.url);
  const title = item.title?.trim();
  if (title && title !== sourceFilename) return title;

  if (item.kind === 'progressive' && !looksTechnical(sourceFilename)) {
    return sourceFilename.replace(/\.[a-z0-9]{2,5}$/i, '');
  }
  return `Video from ${sourceHost(item.url)}`;
}

function looksTechnical(value: string): boolean {
  return (
    value.length > 54 ||
    /\.(m3u8|mpd)$/i.test(value) ||
    /(?:^|[_-])[a-f0-9]{16,}(?:[_.-]|$)/i.test(value) ||
    /\d{12,}/.test(value)
  );
}

function sourceHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'media source';
  }
}

function friendlyContentType(contentType: string | null): string | null {
  const normalized = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  if (!normalized) return null;
  const names: Record<string, string> = {
    'application/vnd.apple.mpegurl': 'HLS playlist',
    'application/x-mpegurl': 'HLS playlist',
    'application/dash+xml': 'DASH manifest',
    'video/mp4': 'MP4',
    'video/webm': 'WebM',
    'audio/mpeg': 'MP3',
    'audio/mp4': 'M4A',
  };
  return names[normalized] ?? normalized;
}

function VariantList({
  item,
  starting,
  error,
  warning,
  onDismissWarning,
  onDownload,
}: {
  item: ResolvedItem;
  starting: string | null;
  error: string | null;
  warning: { variant: Variant; message: string } | null;
  onDismissWarning: () => void;
  onDownload: (variant: Variant, confirmedWithoutHost?: boolean) => void;
}) {
  if (item.protection.protected) {
    return (
      <div class="mx-4 mb-3 rounded border border-amber-400/20 bg-amber-400/10 px-3 py-2">
        <p class="text-[11px] font-medium text-amber-200">
          {t('protectedContent', 'Protected content — not supported')}
        </p>
        <p class="mt-1 text-[11px] text-amber-200/70">{item.protection.reason}</p>
      </div>
    );
  }

  const variants = displayVariants(item.variants);

  return (
    <div class="pb-2">
      {item.warnings.map((warningText) => (
        <p key={warningText} class="mx-4 mb-2 text-[11px] text-amber-200/80">
          {warningText}
        </p>
      ))}
      {error && <p class="mx-4 mb-2 text-[11px] text-red-300">{error}</p>}
      {warning && (
        <div class="mx-4 mb-2 rounded border border-amber-400/20 bg-amber-400/10 px-3 py-2">
          <p class="text-[11px] text-amber-200">{warning.message}</p>
          <div class="mt-2 flex justify-end gap-2">
            <button
              type="button"
              class="rounded px-2 py-1 text-[11px] text-amber-200/80 hover:bg-white/5"
              onClick={onDismissWarning}
            >
              Cancel
            </button>
            <button
              type="button"
              class="rounded bg-amber-300/15 px-2 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-300/25"
              onClick={() => onDownload(warning.variant, true)}
            >
              Download anyway
            </button>
          </div>
        </div>
      )}

      {variants.length === 0 ? (
        <p class="px-4 pb-2 text-[11px] text-ink-dim">No downloadable tracks in this manifest.</p>
      ) : (
        <ul class="mx-4 mb-1 overflow-hidden rounded border border-white/10">
          {variants.map((variant) => (
            <VariantRow
              key={variant.id}
              variant={variant}
              direct={item.kind === 'progressive'}
              external={item.kind === 'youtube'}
              busy={starting === variant.id}
              disabled={starting !== null || item.unsupported}
              onDownload={() => onDownload(variant)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function VariantRow({
  variant,
  direct,
  external,
  busy,
  disabled,
  onDownload,
}: {
  variant: Variant;
  direct: boolean;
  external: boolean;
  busy: boolean;
  disabled: boolean;
  onDownload: () => void;
}) {
  const facts = [
    variant.bandwidth !== null ? `${Math.round(variant.bandwidth / 1000)} kbps` : null,
    variant.durationSec !== null ? formatDuration(variant.durationSec) : null,
    variant.estimatedBytes !== null ? `~${formatBytes(variant.estimatedBytes)}` : null,
    external
      ? 'Best video + audio'
      : direct
        ? 'Direct file'
        : Array.isArray(variant.segments)
          ? `${variant.segments.length} segments`
          : null,
  ].filter((value): value is string => value !== null);

  return (
    <li class="flex items-center gap-2 border-b border-white/5 px-3 py-2 last:border-b-0">
      <span class="min-w-12 shrink-0 font-medium tabular-nums">{describeVariant(variant)}</span>
      <span class="shrink-0 rounded bg-white/5 px-1 py-0.5 text-[10px] uppercase text-ink-dim">
        {variant.contentType}
      </span>
      <span class="min-w-0 flex-1 truncate text-[11px] text-ink-dim" title={variant.codec ?? ''}>
        {facts.join(' · ')}
      </span>
      <button
        type="button"
        onClick={onDownload}
        disabled={disabled}
        class="shrink-0 rounded bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent transition-colors hover:bg-accent/25 disabled:opacity-40"
      >
        {busy ? 'Starting…' : 'Download'}
      </button>
    </li>
  );
}

// --- Downloads --------------------------------------------------------------

const STATE_LABEL: Record<JobRecord['state'], string> = {
  queued: 'Queued',
  running: 'Downloading',
  paused: 'Paused',
  completed: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function DownloadsView({ jobs, onChanged }: { jobs: JobRecord[]; onChanged: () => Promise<void> }) {
  if (jobs.length === 0) {
    return (
      <Centered>
        <p class="text-ink-dim">{t('nothingDownloading', 'Nothing downloading.')}</p>
        <p class="mt-1 text-[11px] text-ink-dim/70">Pick a variant from the Media tab.</p>
      </Centered>
    );
  }

  return (
    <>
      <ul class="min-h-0 flex-1 divide-y divide-white/5 overflow-y-auto">
        {jobs.map((job) => (
          <JobRow key={job.id} job={job} onChanged={onChanged} />
        ))}
      </ul>
      <HostBanner />
    </>
  );
}

/**
 * Surfaces the companion app's absence before a download ends in it, rather than
 * after the user has waited for one.
 */
function HostBanner() {
  const [status, setStatus] = useState<HostStatus | null>(null);

  useEffect(() => {
    void (async () => {
      const response = await send({ type: 'host-status' });
      if (response?.type === 'host-status') setStatus(response.status);
    })();
  }, []);

  if (status === null) return null;

  if (status.available && status.ffmpeg.found) {
    return (
      <footer class="shrink-0 border-t border-white/10 px-4 py-2 text-[11px] text-ink-dim/70">
        Companion app ready · ffmpeg {status.ffmpeg.version}
      </footer>
    );
  }

  const reason = status.available
    ? (status.ffmpeg.reason ?? 'ffmpeg was not found.')
    : status.reason;

  return (
    <footer class="shrink-0 border-t border-amber-400/20 bg-amber-400/10 px-4 py-2">
      <p class="text-[11px] text-amber-200">{t('companionMissing', 'Companion app unavailable')}</p>
      <p class="mt-0.5 text-[11px] text-amber-200/70">{reason}</p>
      <p class="mt-0.5 text-[11px] text-amber-200/70">
        Single-file and fragmented-MP4 downloads still work without it.
      </p>
    </footer>
  );
}

function JobRow({ job, onChanged }: { job: JobRecord; onChanged: () => Promise<void> }) {
  const act = useCallback(
    async (request: Request) => {
      await send(request);
      await onChanged();
    },
    [onChanged],
  );

  const { completed, total, bytes, totalBytes } = job.progress;
  const percent =
    totalBytes !== undefined && totalBytes > 0
      ? Math.min(100, Math.round((bytes / totalBytes) * 100))
      : total === 0
        ? 0
        : Math.round((completed / total) * 100);
  const done = job.state === 'completed';
  const failed = job.state === 'failed';
  const delivered = job.delivery?.kind === 'muxed' || job.delivery?.kind === 'saved';
  // Every segment is on disk but no file was produced: retrying delivery is the
  // useful action, not re-downloading hundreds of megabytes.
  const canRetryDelivery = failed && completed >= total && total > 0;

  return (
    <li class="px-4 py-3">
      <div class="flex items-baseline gap-2">
        <p class="min-w-0 flex-1 truncate font-medium" title={job.title}>
          {job.title}
        </p>
        <span class="shrink-0 text-[11px] tabular-nums text-ink-dim">
          {job.externalDownload
            ? `${Math.round(completed)}%`
            : totalBytes !== undefined && totalBytes > 0
              ? `${formatBytes(bytes)} / ${formatBytes(totalBytes)}`
              : `${completed}/${total}`}
        </span>
      </div>

      <div
        class="mt-2 h-1 overflow-hidden rounded-full bg-white/10"
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${job.title} progress`}
      >
        <div
          class={`h-full rounded-full transition-[width] ${failed ? 'bg-red-400' : 'bg-accent'}`}
          style={`width: ${percent}%`}
        />
      </div>

      <div class="mt-1.5 flex items-center gap-2 text-[11px] text-ink-dim">
        <span>{job.stage ?? STATE_LABEL[job.state]}</span>
        {bytes > 0 && totalBytes === undefined && <span>· {formatBytes(bytes)}</span>}
        <span class="ml-auto flex gap-1">
          {delivered && (
            <Action onClick={() => act({ type: 'open-folder', jobId: job.id })}>Show file</Action>
          )}
          {(job.state === 'running' || job.state === 'queued') && (
            <Action onClick={() => act({ type: 'cancel-job', jobId: job.id })}>Cancel</Action>
          )}
          {canRetryDelivery && (
            <Action onClick={() => act({ type: 'retry-delivery', jobId: job.id })}>Retry</Action>
          )}
          {(job.state === 'paused' || (failed && !canRetryDelivery)) && (
            <Action onClick={() => act({ type: 'resume-job', jobId: job.id })}>Resume</Action>
          )}
          {(done || failed || job.state === 'cancelled') && (
            <Action onClick={() => act({ type: 'remove-job', jobId: job.id })}>Remove</Action>
          )}
        </span>
      </div>

      {job.delivery?.kind === 'muxed' && (
        <p class="mt-1 truncate text-[11px] text-ink-dim/70" title={job.delivery.outputPath}>
          Saved to {job.delivery.outputPath}
        </p>
      )}
      {job.delivery?.kind === 'saved' && (
        <p class="mt-1 truncate text-[11px] text-ink-dim/70">Saved as {job.delivery.filename}</p>
      )}
      {job.error && <p class="mt-1 text-[11px] text-red-300">{job.error.message}</p>}
      {canRetryDelivery && (
        <p class="mt-1 text-[11px] text-ink-dim/70">
          Every segment is downloaded — only the final step failed, so retrying is cheap.
        </p>
      )}
    </li>
  );
}

function Action({ onClick, children }: { onClick: () => void; children: ComponentChildren }) {
  return (
    <button
      type="button"
      onClick={onClick}
      class="rounded px-1.5 py-0.5 text-[11px] text-ink-dim transition-colors hover:bg-white/10 hover:text-ink"
    >
      {children}
    </button>
  );
}

const pad = (value: number) => String(value).padStart(2, '0');

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}
