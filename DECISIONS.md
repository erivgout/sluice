# Decisions

Deviations from `PLAN.md`, and choices the plan left open. One line of rationale
each. Newest last.

## M0 — Scaffold

- **Go module path is `github.com/erivgout/sluice/native-host`**, matching the
  repository it now lives in. (It was a placeholder until M6.)
- **TypeScript 7** (the native compiler) rather than 5.9. It is the current
  stable release and typechecks the workspace cleanly; drop to `^5.9.3` if a
  toolchain incompatibility surfaces.
- **oxlint + Prettier instead of ESLint + typescript-eslint.** `tsc --noEmit`
  with `strict` and `noUncheckedIndexedAccess` already carries the type-level
  load, so the linter only needs to catch correctness bugs, and oxlint does that
  in milliseconds. Revisit if a type-aware rule turns out to be worth the cost.
- **Firefox target is MV3, not WXT's MV2 default.** The plan specifies Manifest
  V3 for both browsers. Firefox MV3 uses a non-persistent event page rather than
  a service worker, which is a real constraint on the background entrypoint — see
  `docs/architecture.md`.
- **`browser_specific_settings.gecko.data_collection_permissions: { required: ["none"] }`.**
  AMO requires the declaration for new extensions; "none" is simply true here.
- **Icons are generated, not drawn.** `scripts/generate-icons.mjs` rasterizes an
  analytic shape with no image dependencies, so the 16px and 128px icons come
  from one source. The PNGs are committed so a fresh clone builds without it.
- **Test corpus has eight targets, not the plan's three.** The plan's §7 sketch
  covers HLS, DASH and multi-bitrate; `hls-fmp4`, `hls-byterange`,
  `hls-audio-group`, `dash-multi` and `progressive` were added because each maps
  to a specific §5.3/§5.4 parser requirement that M2 has to prove.
- **`packages/manifests/src/protection.ts` does not exist yet.** The plan calls
  for it in M2 and it is security-critical; an empty stub in M0 would be an
  invitation to forget it. `types.ts` ships now because the whole workspace
  depends on the data model.
- **Work done directly rather than delegated.** `PLAN.md` §8 suggests handing
  scaffolding to a cheaper model. At this size the delegation overhead exceeded
  the work; the load-bearing milestones (M2, M3, M4) are where §8 starts paying.

## Rename — `openvdh` → `sluice`

- **The project is now `sluice`.** One mechanical substitution: npm package
  names (`@sluice/manifests`, `@sluice/engine`, `sluice-extension`), the Go
  module path, the host binary (`sluice-host`), the native messaging host id
  (`dev.sluice.host`), and the Firefox extension id (`sluice@sluice.invalid`).
- **`PLAN.md` was updated in place for the rename** and is otherwise unchanged
  from the original brief. Leaving it saying `openvdh` would have made every
  command in §5.7 stale.

## M1 — Detection

- **The registry stores `DetectedMedia`, not `MediaItem`.** `MediaItem` (PLAN
  §5.1) requires `variants` and a `ProtectionStatus`; neither is knowable before
  the manifest is parsed, and asserting `protected: false` at detection time
  would be a guess on the one question where guessing is unacceptable. M2
  upgrades one into the other.
- **Detection logic lives in `extension/lib/`, not in a workspace package.** It
  is neither manifest parsing nor download orchestration, so neither existing
  package fits. It is still `browser.*`-free and clock-free so it stays testable
  in plain Node — the entrypoints are the only browser-bound layer.
- **Segment suppression is two rules, not one.** An extension deny-list for the
  unambiguous cases, plus a sibling-of-known-manifest check for the ambiguous
  ones (`.mp4`, `.m4a`, `.aac`). Documented with its failure mode in
  `docs/architecture.md`.
- **Tab lifecycle uses `webRequest.onBeforeRequest` on `main_frame`** rather
  than the `webNavigation` API, which keeps one permission off the manifest and
  fires before the new page's media requests.
- **Cookies are not captured into `RequestContext`.** The browser attaches them
  itself; storing them would be redundant and a needless place for credentials.
- **Registry state persists to `storage.session`.** MV3 evicts the worker
  aggressively, and session storage has exactly the right lifetime — cleared when
  the browser closes.
- **Integration tests run against a local corpus server** (`scripts/corpus-server.mjs`)
  rather than mocked headers, so "segment requests don't create duplicates" is
  proven against a real player request sequence. They skip when the corpus is
  missing, so CI generates it and then asserts it exists — otherwise CI could go
  green with no integration coverage at all.
- **The `progressive` corpus fixture is bitrate-pinned.** `testsrc` compresses so
  well that a default-quality clip fell under the 512 KB progressive threshold at
  short `--duration` values, so the fixture silently stopped exercising the rule
  it exists for. It now declares a minimum size that generation enforces.

## M2 — Parsers and the protection guard

- **The MPD XML parser is hand-written** (`src/dash/xml.ts`) rather than using
  `DOMParser` or an XML library. `DOMParser` does not exist in an MV3 service
  worker, so depending on it would force every DASH parse through an offscreen
  document; and an XML library would break the package's dependency-free rule.
  PLAN §5.4 forbids regexing XML, and this does not — it is a real scanner that
  tracks quoting, comments and CDATA.
- **`packages/manifests` compiles with no ambient types at all.**
  `tsconfig.json` covers `src` with `lib: ["ES2023"], types: []`, so `fetch`,
  `document`, `Buffer` and `fs` are unavailable and the package's purity is
  enforced by the type checker rather than by convention. The one global it does
  need, WHATWG `URL`, is declared in `src/globals.d.ts`. Tests need Node, so they
  are checked separately via `tsconfig.test.json`.
- **`Variant` gained a `url` field**, which PLAN §5.1 does not list. A `'lazy'`
  variant is unresolvable without knowing where its own media playlist lives.
- **The protection guard reports the most _informative_ reason, not the first.**
  Manifests routinely declare generic `mp4protection` before the element naming
  the key system, so document order would consistently show the less useful of
  the two. The ranking chooses only between refusals — it can never turn one
  into an allow, and there is a test pinning that.
- **The guard scans the whole MPD, not just the period v1 downloads.** Otherwise
  protection declared in a later period would be invisible to it.
- **49 fixtures, against a required 25.** The fixture list doubles as the parser
  spec; each states the edge case it exists for. The set that must be _refused_
  is written out explicitly in `test/sweep.test.ts` rather than derived from
  filenames, so it can be read and reviewed directly.
- **Fixtures are realistic, not real.** PLAN §7 asks for "real-world manifests,
  sanitized"; PLAN §9 forbids naming or targeting any commercial service. These
  are modelled on common packager output with `.invalid` hostnames, which
  satisfies the first without brushing against the second.
- **Oracle divergences are listed with reasons** in `test/oracle.test.ts` rather
  than the assertions being loosened. A silent divergence is the exact failure
  that cross-checking exists to catch.
- **`Referer` and `Origin` are not yet replayed on manifest fetches.** They are
  forbidden header names, so `fetch` drops them silently; replaying them needs a
  `declarativeNetRequest` rule scoped to the in-flight request, which lands with
  the download engine in M3. The values are already captured and stored, so
  nothing has to be re-detected. Cookies and custom auth headers do work today.

## M3 — Download engine

- **The segment store is the source of truth for progress, not a counter.** A
  job record persists the plan; which segments are done is read back from the
  store on resume. Persisting a parallel list of completed sequences would be a
  second copy of the same fact, free to drift from the first — and after a
  worker eviction, the copy that matters is the bytes actually on disk.
- **A job left `running` in storage comes back as `paused`, never trusted.** The
  worker dying is exactly when that field is least reliable.
- **404 and 410 are fatal too**, alongside the 401/403 that PLAN §5.6 names.
  A missing segment will not appear on the fourth attempt, and burning four
  attempts with backoff on each of 500 segments turns a fast failure into a
  multi-minute one. 408, 429 and 5xx stay retryable.
- **A range response of the wrong length is a hard failure, not a retry.** A
  server that ignores `Range` returns the whole file; writing that as a segment
  would corrupt the output with nothing surfacing as an error.
- **Full jitter on backoff**, not a fixed multiplier: the delay is a random
  fraction of `base * 2^(attempt-1)`, so a wave of segments failing together
  does not retry in lockstep against an origin that is already struggling.
- **Segments are written to a `.part` name and renamed.** An interrupted write
  must never leave a short file that `list` would then report as complete — that
  would corrupt a resumed download in the one place it is hardest to notice.
- **Cancel deletes the staged segments; failing does not.** Cancelling is an
  explicit "I don't want this", whereas a failure is something the user may well
  want to resume. `remove` is the separate, explicit discard.
- **`no-await-in-loop` is disabled repo-wide.** It fired fifteen times, every
  one of them on a sequential await that is the design — the scheduler's worker
  loop _is_ the concurrency control, and parallelising it would defeat the
  point. A rule that only ever fires on correct code is misconfigured.
- **Downloads persist to `storage.local`, detection to `storage.session`.** A
  download should survive a browser restart; a page's detected media should not.
- **The queue UI landed in M3 rather than M5.** PLAN §6 puts it in M5, but
  progress reporting is an M3 deliverable and there was nowhere to show it.
  Open-folder and retry-after-mux remain M5.

## M4 — Native host

- **A clean EOF on stdin does not cancel work in flight.** MV3 evicts a service
  worker after roughly thirty seconds idle, so a long remux routinely outlives
  the worker that started it. Killing a nearly-finished mux because the browser
  went to sleep would discard the whole download for nothing. An explicit
  `cancel` message still cancels, and so does a corrupt frame.
- **`reg.exe` rather than `golang.org/x/sys/windows/registry`.** Keeps the host
  dependency-free and cross-compiling to a single static binary with no build
  tags. It is invoked with an argv slice — never a shell — so arguments cannot
  be reinterpreted.
- **Chromium targets are skipped without `--chrome-id`.** An unpacked
  extension's id is not knowable ahead of time, and a manifest with an empty
  `allowed_origins` installs successfully and then silently never works. Failing
  loudly with instructions beats a registration that looks fine.
- **Browsers that are not installed are skipped, not failed.** Registering for a
  browser the user does not have is not an error, and a blanket failure would
  hide the registrations that did succeed.
- **`Sanitize` returns the resolved path and callers must use it.** Resolving
  symlinks can change the path; writing to the unresolved one would defeat the
  check that was just performed. There is a test for the symlinked-parent
  escape, which is the case every other check passes.
- **A failed mux keeps its staged inputs and deletes its partial output.** The
  inputs are expensive to re-download and useful for diagnosis; a truncated
  output looks like a finished download that will not play.
- **`FirefoxExtensionID` is asserted against `wxt.config.ts` in a test.** If the
  two drift, Firefox simply never launches the host, with no error anywhere the
  user would think to look.

## M5 — End to end

- **Staged tracks go through `chrome.downloads` to reach the host.** This is the
  awkward joint in the design and the plan does not address it: `docs/protocol.md`
  says "send file paths, the host reads from disk", but OPFS lives inside the
  browser profile in an opaque form that no external process can read. So each
  track is concatenated in the offscreen document, handed to `chrome.downloads`
  to land in a staging folder, and `downloads.search` supplies the absolute path
  the browser actually used. Those paths go to the host. It is more moving parts
  than the plan implies, but it is the only route that keeps media bytes off the
  1 MB stdio channel.
- **The output directory is derived from where the browser put the staging
  files**, not from guessing the Downloads path. The user may have moved it, and
  the host would refuse a wrong guess anyway.
- **`URL.createObjectURL` forces the offscreen document.** It does not exist in
  an MV3 service worker and `chrome.downloads` needs a URL. Firefox needs no
  offscreen document — its MV3 background already runs in a document context —
  so the code feature-detects rather than branching on browser name.
- **Concatenated MPEG-TS is refused without the host.** It is not an MP4 however
  it is named, and saving it as one is exactly the "silently produce a broken
  file" PLAN §5.8 rules out. Fragmented MP4 _is_ concatenated, because with its
  init segment it really does join into a valid file — that is what makes the
  degraded mode worth having rather than a stub.
- **Delivery failing is not the download failing.** The segments stay on disk and
  the queue offers "Retry", because re-running a mux is seconds and re-running a
  download is hundreds of megabytes. Staged segments are only discarded once
  there is a file to show for them.
- **`SafeFilename` is implemented twice, in TypeScript and Go**, with the same
  cases asserted in both test suites. The host's copy is the security boundary;
  the extension's exists so the user gets a sensible name rather than a
  rejection. A drift shows up as downloads that mysteriously fail, so the shared
  cases are pinned on both sides.
- **`SLUICE_OUTPUT_ROOTS` was added to the host.** It is how a user relocates
  output, and how the end-to-end test points the host at a temporary directory
  instead of the real Downloads folder.

## M6 — Hardening and release

- **Settings are four options, saved on change.** Every one is something the
  plan calls for and a user has a real reason to change. Anything configurable
  only because it was easy to make configurable is a maintenance cost and a
  support question. No Save button: the settings are independent and none can
  fail in a way worth confirming first.
- **`normalizeSettings` treats storage as untrusted.** Storage survives extension
  upgrades, so a value written by a version that no longer exists can be any
  shape at all.
- **`t()` takes the English string inline as its fallback.** The call sites are
  the expensive part of i18n, so they ship now; the strings stay readable in
  source, and a missing key degrades to correct English rather than to a raw
  identifier. WXT types the key union from the messages file, so a typo is a
  compile error.
- **SPDX headers rather than the full GPL boilerplate.** Two lines per file
  instead of twelve, which is the modern convention and does not bury the file's
  own documentation under a licence notice.
- **`docs/errors.md` is organised by what the user sees**, not by which module
  raised it. The rule it enforces: name the thing that is wrong, not the layer
  that noticed. "Install the companion app" is wrong advice when the companion
  app is installed and ffmpeg is missing.
- **Version bumped to 0.1.0.** Feature-complete against the plan, and 0.0.0 would
  misdescribe it. Still 0.x because it has not been run in a real browser.
- **`options_ui.open_in_tab` is set via a meta tag in the page**, not a manifest
  key — WXT owns `options_ui` and overwrites the key.
- **The fresh-clone check is a real git clone into a temp directory**, not a VM.
  It follows the README from nothing: install, corpus, test, typecheck, lint,
  build both browsers, go test, go build, probe. A clean VM would additionally
  prove the toolchain prerequisites, which this cannot.
