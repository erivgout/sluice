# Decisions

Deviations from `PLAN.md`, and choices the plan left open. One line of rationale
each. Newest last.

## M0 — Scaffold

- **Go module path is `github.com/sluice/sluice/native-host`.** Placeholder —
  update it when the repository actually exists somewhere.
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
