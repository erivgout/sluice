// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Settings page.
 *
 * Saves on change rather than behind a Save button: there are four settings, all
 * of them independent, and nothing here can fail in a way the user needs to
 * confirm first.
 */
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { t } from '@/lib/i18n';
import type { HostStatus } from '@/lib/native';
import type { Request, Response } from '@/lib/messages';
import {
  DEFAULT_SETTINGS,
  MAX_CONCURRENCY,
  MIN_CONCURRENCY,
  applyTemplate,
  loadSettings,
  saveSettings,
} from '@/lib/settings';
import type { Settings } from '@/lib/settings';

export function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [host, setHost] = useState<HostStatus | null>(null);

  useEffect(() => {
    void loadSettings().then(setSettings);
    void (async () => {
      const response = (await browser.runtime.sendMessage({ type: 'host-status' } as Request)) as
        Response | undefined;
      if (response?.type === 'host-status') setHost(response.status);
    })();
  }, []);

  const update = useCallback(async (patch: Partial<Settings>) => {
    setSettings(await saveSettings(patch));
  }, []);

  if (settings === null) {
    return <main class="mx-auto max-w-2xl px-6 py-10 text-ink-dim">Loading…</main>;
  }

  const preview = applyTemplate(settings.filenameTemplate, {
    title: 'Example video',
    height: 1080,
    date: new Date(),
  });

  return (
    <main class="mx-auto max-w-2xl px-6 py-10">
      <header class="mb-8 flex items-center gap-2">
        <span class="size-2.5 rounded-full bg-accent" aria-hidden="true" />
        <h1 class="text-lg font-semibold tracking-tight">{t('optionsTitle', 'sluice settings')}</h1>
        <span class="ml-auto text-[11px] tabular-nums text-ink-dim">
          v{browser.runtime.getManifest().version}
        </span>
      </header>

      <Field
        label="Parallel downloads"
        hint={`How many segments to fetch at once. More is faster up to a point; too many will get you rate-limited. Default ${DEFAULT_SETTINGS.concurrency}.`}
      >
        <div class="flex items-center gap-3">
          <input
            type="range"
            min={MIN_CONCURRENCY}
            max={MAX_CONCURRENCY}
            value={settings.concurrency}
            class="flex-1 accent-accent"
            onInput={(event) =>
              void update({ concurrency: Number((event.target as HTMLInputElement).value) })
            }
          />
          <output class="w-8 text-right tabular-nums">{settings.concurrency}</output>
        </div>
      </Field>

      <Field
        label="Filename"
        hint="Placeholders: {title}, {height}, {date}. Anything else is left as written."
      >
        <input
          type="text"
          value={settings.filenameTemplate}
          spellcheck={false}
          class="w-full rounded border border-white/15 bg-white/5 px-3 py-2 font-mono text-[13px] outline-none focus:border-accent"
          onInput={(event) =>
            void update({ filenameTemplate: (event.target as HTMLInputElement).value })
          }
        />
        <p class="mt-1.5 text-[11px] text-ink-dim">
          Example: <span class="font-mono text-ink-dim">{preview}.mp4</span>
        </p>
      </Field>

      <Field
        label="Output folder"
        hint="Leave empty to use the browser's download folder. The companion app only writes inside its allowed directories, so anything else will be refused."
      >
        <input
          type="text"
          value={settings.outputDirectory}
          placeholder="(browser download folder)"
          spellcheck={false}
          class="w-full rounded border border-white/15 bg-white/5 px-3 py-2 font-mono text-[13px] outline-none focus:border-accent"
          onInput={(event) =>
            void update({ outputDirectory: (event.target as HTMLInputElement).value })
          }
        />
        {host?.available && host.outputRoots.length > 0 && (
          <p class="mt-1.5 text-[11px] text-ink-dim">
            Allowed: <span class="font-mono">{host.outputRoots.join(', ')}</span>
          </p>
        )}
      </Field>

      <Field label="Warnings" hint="">
        <label class="flex cursor-pointer items-start gap-2.5">
          <input
            type="checkbox"
            checked={settings.warnWithoutHost}
            class="mt-0.5 accent-accent"
            onChange={(event) =>
              void update({ warnWithoutHost: (event.target as HTMLInputElement).checked })
            }
          />
          <span class="text-[13px] text-ink-dim">
            Warn before starting a download that will need the companion app.
          </span>
        </label>
      </Field>

      <section class="mt-8 rounded border border-white/10 px-4 py-3">
        <h2 class="text-sm font-medium">Companion app</h2>
        <HostDetail status={host} />
      </section>

      <footer class="mt-8 text-[11px] text-ink-dim/70">
        sluice does not circumvent DRM, and collects nothing. Protected content is refused when the
        manifest is parsed. You are responsible for respecting the terms of the sites you use it on.
      </footer>
    </main>
  );
}

function HostDetail({ status }: { status: HostStatus | null }) {
  if (status === null) return <p class="mt-1 text-[13px] text-ink-dim">Checking…</p>;

  if (!status.available) {
    return (
      <>
        <p class="mt-1 text-[13px] text-amber-200">Not reachable</p>
        <p class="mt-1 text-[11px] text-ink-dim">{status.reason}</p>
        <Snippet>go build -o sluice-host . && ./sluice-host install --chrome-id &lt;id&gt;</Snippet>
      </>
    );
  }

  if (!status.ffmpeg.found) {
    return (
      <>
        {/* The distinction matters: telling someone to install the companion app
            is wrong advice when the companion app is what is already working. */}
        <p class="mt-1 text-[13px] text-amber-200">Installed, but ffmpeg is missing</p>
        <p class="mt-1 text-[11px] text-ink-dim">{status.ffmpeg.reason}</p>
        <Snippet>SLUICE_FFMPEG=/path/to/ffmpeg</Snippet>
      </>
    );
  }

  return (
    <>
      <p class="mt-1 text-[13px] text-ink">Ready</p>
      <p class="mt-1 text-[11px] text-ink-dim">
        host {status.hostVersion} · ffmpeg {status.ffmpeg.version}
        {status.ytDlp.found ? ` · yt-dlp ${status.ytDlp.version}` : ''}
      </p>
      {status.ffmpeg.path && (
        <p class="mt-0.5 truncate font-mono text-[11px] text-ink-dim/70">{status.ffmpeg.path}</p>
      )}
      {!status.ytDlp.found && (
        <p class="mt-1 text-[11px] text-amber-200">YouTube unavailable: {status.ytDlp.reason}</p>
      )}
    </>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint: string;
  children: ComponentChildren;
}) {
  return (
    <section class="mb-7">
      <h2 class="mb-1 text-sm font-medium">{label}</h2>
      {hint !== '' && <p class="mb-2.5 text-[11px] text-ink-dim">{hint}</p>}
      {children}
    </section>
  );
}

function Snippet({ children }: { children: ComponentChildren }) {
  return (
    <pre class="mt-2 overflow-x-auto rounded bg-white/5 px-3 py-2 font-mono text-[11px] text-ink-dim">
      {children}
    </pre>
  );
}
