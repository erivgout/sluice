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
