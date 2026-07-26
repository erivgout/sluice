/**
 * M2 popup: detected media, expanding to real parsed variants.
 *
 * Manifests are fetched lazily — clicking a row is what triggers the parse, so
 * merely opening the popup does not fire a request per detected item.
 */
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { filenameOf, formatBytes } from '@/lib/detect';
import type { Request, Response } from '@/lib/messages';
import { describeVariant, sortVariants } from '@/lib/resolve';
import type { ResolvedItem } from '@/lib/resolve';
import type { DetectedMedia } from '@/lib/types';
import type { Variant } from '@sluice/manifests';

type State =
  | { status: 'loading' }
  | { status: 'ready'; items: DetectedMedia[] }
  | { status: 'error'; message: string };

const KIND_LABEL: Record<DetectedMedia['kind'], string> = {
  hls: 'HLS',
  dash: 'DASH',
  progressive: 'FILE',
};

async function send(request: Request): Promise<Response | undefined> {
  return (await browser.runtime.sendMessage(request)) as Response | undefined;
}

export function App() {
  const { version } = browser.runtime.getManifest();
  const [tabId, setTabId] = useState<number | null>(null);
  const [state, setState] = useState<State>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
        if (typeof tab?.id !== 'number') throw new Error('No active tab.');

        const response = await send({ type: 'list-media', tabId: tab.id });
        if (cancelled) return;

        if (response?.type === 'media-list') {
          setTabId(tab.id);
          setState({ status: 'ready', items: response.items });
          return;
        }
        throw new Error(
          response?.type === 'error' ? response.message : 'The background worker did not reply.',
        );
      } catch (error) {
        if (cancelled) return;
        setState({
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div class="flex max-h-[580px] min-h-[240px] flex-col">
      <header class="flex shrink-0 items-center gap-2 border-b border-white/10 px-4 py-3">
        <span class="size-2 rounded-full bg-accent" aria-hidden="true" />
        <h1 class="text-sm font-semibold tracking-tight">sluice</h1>
        {state.status === 'ready' && state.items.length > 0 && (
          <span class="rounded bg-white/10 px-1.5 py-0.5 text-[11px] tabular-nums text-ink-dim">
            {state.items.length}
          </span>
        )}
        <span class="ml-auto text-[11px] tabular-nums text-ink-dim">v{version}</span>
      </header>

      {state.status === 'loading' && <Centered>Scanning this page…</Centered>}

      {state.status === 'error' && (
        <Centered>
          <p class="text-ink-dim">Couldn't reach the detector.</p>
          <p class="mt-1 text-[11px] text-ink-dim/70">{state.message}</p>
        </Centered>
      )}

      {state.status === 'ready' && state.items.length === 0 && (
        <Centered>
          <p class="text-ink-dim">No media detected on this page.</p>
          <p class="mt-1 text-[11px] text-ink-dim/70">
            Detection watches network traffic — try starting playback.
          </p>
        </Centered>
      )}

      {state.status === 'ready' && state.items.length > 0 && tabId !== null && (
        <ul class="min-h-0 flex-1 divide-y divide-white/5 overflow-y-auto">
          {state.items.map((item) => (
            <MediaRow key={item.id} item={item} tabId={tabId} />
          ))}
        </ul>
      )}

      <footer class="shrink-0 border-t border-white/10 px-4 py-2 text-[11px] text-ink-dim/70">
        Downloading lands in milestone 3.
      </footer>
    </div>
  );
}

function Centered({ children }: { children: ComponentChildren }) {
  return (
    <main class="flex flex-1 flex-col items-center justify-center px-6 py-10 text-center">
      {children}
    </main>
  );
}

type RowState =
  | { status: 'collapsed' }
  | { status: 'loading' }
  | { status: 'resolved'; item: ResolvedItem }
  | { status: 'error'; message: string };

function MediaRow({ item, tabId }: { item: DetectedMedia; tabId: number }) {
  const [row, setRow] = useState<RowState>({ status: 'collapsed' });

  const toggle = useCallback(() => {
    if (row.status !== 'collapsed') {
      setRow({ status: 'collapsed' });
      return;
    }

    setRow({ status: 'loading' });
    void (async () => {
      const response = await send({ type: 'resolve-media', tabId, id: item.id });
      if (response?.type === 'media-resolved') setRow({ status: 'resolved', item: response.item });
      else {
        setRow({
          status: 'error',
          message: response?.type === 'error' ? response.message : 'No reply from the worker.',
        });
      }
    })();
  }, [row.status, tabId, item.id]);

  const details = [
    item.contentLength !== null ? formatBytes(item.contentLength) : null,
    item.contentType,
    item.source === 'dom' ? 'found in page' : null,
  ].filter((value): value is string => value !== null);

  return (
    <li>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={row.status === 'resolved'}
        class="flex w-full items-start gap-2 px-4 py-3 text-left transition-colors hover:bg-white/5"
      >
        <span class="mt-px shrink-0 rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-accent">
          {KIND_LABEL[item.kind]}
        </span>
        <span class="min-w-0 flex-1">
          <span class="block truncate font-medium" title={item.url}>
            {item.title ?? filenameOf(item.url)}
          </span>
          <span class="block truncate text-[11px] text-ink-dim" title={item.url}>
            {item.url}
          </span>
          {details.length > 0 && (
            <span class="mt-1 block text-[11px] text-ink-dim/70">{details.join(' · ')}</span>
          )}
        </span>
        <span
          class="mt-0.5 shrink-0 text-ink-dim transition-transform"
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

      {row.status === 'resolved' && <VariantList item={row.item} />}
    </li>
  );
}

function VariantList({ item }: { item: ResolvedItem }) {
  if (item.protection.protected) {
    return (
      <div class="mx-4 mb-3 rounded border border-amber-400/20 bg-amber-400/10 px-3 py-2">
        <p class="text-[11px] font-medium text-amber-200">Protected content — not supported</p>
        <p class="mt-1 text-[11px] text-amber-200/70">{item.protection.reason}</p>
      </div>
    );
  }

  const variants = sortVariants(item.variants);

  return (
    <div class="pb-2">
      {item.warnings.map((warning) => (
        <p key={warning} class="mx-4 mb-2 text-[11px] text-amber-200/80">
          {warning}
        </p>
      ))}

      {variants.length === 0 ? (
        <p class="px-4 pb-2 text-[11px] text-ink-dim">No downloadable tracks in this manifest.</p>
      ) : (
        <ul class="mx-4 mb-1 overflow-hidden rounded border border-white/10">
          {variants.map((variant) => (
            <VariantRow key={variant.id} variant={variant} />
          ))}
        </ul>
      )}
    </div>
  );
}

function VariantRow({ variant }: { variant: Variant }) {
  const facts = [
    variant.bandwidth !== null ? `${Math.round(variant.bandwidth / 1000)} kbps` : null,
    variant.durationSec !== null ? formatDuration(variant.durationSec) : null,
    variant.estimatedBytes !== null ? `~${formatBytes(variant.estimatedBytes)}` : null,
    Array.isArray(variant.segments) ? `${variant.segments.length} segments` : null,
  ].filter((value): value is string => value !== null);

  return (
    <li class="flex items-baseline gap-2 border-b border-white/5 px-3 py-2 last:border-b-0">
      <span class="w-14 shrink-0 font-medium tabular-nums">{describeVariant(variant)}</span>
      <span class="shrink-0 rounded bg-white/5 px-1 py-0.5 text-[10px] uppercase text-ink-dim">
        {variant.contentType}
      </span>
      <span class="min-w-0 flex-1 truncate text-[11px] text-ink-dim" title={variant.codec ?? ''}>
        {facts.join(' · ')}
      </span>
    </li>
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
