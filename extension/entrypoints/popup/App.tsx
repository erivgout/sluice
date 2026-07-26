/**
 * M1 popup: the raw detection list.
 *
 * Everything shown here is what the detectors saw — no manifest has been fetched
 * or parsed yet, so there are no variants and no protection status. M2 replaces
 * each row's body with the real variant list.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { filenameOf, formatBytes } from '@/lib/detect';
import type { Request, Response } from '@/lib/messages';
import type { DetectedMedia } from '@/lib/types';

type State =
  | { status: 'loading' }
  | { status: 'ready'; items: DetectedMedia[] }
  | { status: 'error'; message: string };

const KIND_LABEL: Record<DetectedMedia['kind'], string> = {
  hls: 'HLS',
  dash: 'DASH',
  progressive: 'FILE',
};

export function App() {
  const { version } = browser.runtime.getManifest();
  const [state, setState] = useState<State>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
        if (typeof tab?.id !== 'number') throw new Error('No active tab.');

        const request: Request = { type: 'list-media', tabId: tab.id };
        const response = (await browser.runtime.sendMessage(request)) as Response | undefined;
        if (cancelled) return;

        if (response?.type === 'media-list') {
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
    <div class="flex max-h-[560px] min-h-[220px] flex-col">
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

      {state.status === 'ready' && state.items.length > 0 && (
        <ul class="min-h-0 flex-1 divide-y divide-white/5 overflow-y-auto">
          {state.items.map((item) => (
            <MediaRow key={item.id} item={item} />
          ))}
        </ul>
      )}

      <footer class="shrink-0 border-t border-white/10 px-4 py-2 text-[11px] text-ink-dim/70">
        Variant selection and downloading land in milestone 2.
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

function MediaRow({ item }: { item: DetectedMedia }) {
  const details = [
    item.contentLength !== null ? formatBytes(item.contentLength) : null,
    item.contentType,
    item.source === 'dom' ? 'found in page' : null,
  ].filter((value): value is string => value !== null);

  return (
    <li class="px-4 py-3">
      <div class="flex items-start gap-2">
        <span class="mt-px shrink-0 rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-accent">
          {KIND_LABEL[item.kind]}
        </span>
        <div class="min-w-0 flex-1">
          <p class="truncate font-medium" title={item.url}>
            {item.title ?? filenameOf(item.url)}
          </p>
          <p class="truncate text-[11px] text-ink-dim" title={item.url}>
            {item.url}
          </p>
          {details.length > 0 && (
            <p class="mt-1 text-[11px] text-ink-dim/70">{details.join(' · ')}</p>
          )}
        </div>
      </div>
    </li>
  );
}
