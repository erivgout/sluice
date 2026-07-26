/**
 * M0 popup: a placeholder shell.
 *
 * M1 replaces the body with the detected-media list fed by the background
 * registry; M2 fills in real variants. Keep the chrome (header/footer) — only
 * the middle section is scaffolding.
 */
export function App() {
  const { version } = browser.runtime.getManifest();

  return (
    <div class="flex min-h-[220px] flex-col">
      <header class="flex items-center gap-2 border-b border-white/10 px-4 py-3">
        <span class="size-2 rounded-full bg-accent" aria-hidden="true" />
        <h1 class="text-sm font-semibold tracking-tight">openvdh</h1>
        <span class="ml-auto text-[11px] text-ink-dim tabular-nums">v{version}</span>
      </header>

      <main class="flex flex-1 flex-col items-center justify-center gap-1 px-6 py-8 text-center">
        <p class="text-ink-dim">No media detected on this page.</p>
        <p class="text-[11px] text-ink-dim/70">Detection lands in milestone 1.</p>
      </main>
    </div>
  );
}
