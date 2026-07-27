// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The one ambient global this package uses.
 *
 * `packages/manifests` deliberately compiles without the `DOM` lib so that
 * `fetch`, `document` and friends are genuinely unavailable — the package's
 * purity is enforced by the type checker rather than by convention. But the
 * WHATWG URL parser is a language-level global in both Node and browsers, and
 * URI resolution is core to what these parsers do, so it is declared here with
 * only the surface that is actually used.
 */
declare class URL {
  constructor(url: string, base?: string);
  href: string;
  origin: string;
  protocol: string;
  host: string;
  hostname: string;
  pathname: string;
  search: string;
  hash: string;
  toString(): string;
}
