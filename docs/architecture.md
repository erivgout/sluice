# Architecture

> Status: milestone 0. This document grows with each milestone; sections marked
> _(M_n_)_ describe work that is planned, not built.

## The shape of the problem

Modern players do not put a media URL in the DOM. They use Media Source
Extensions: JavaScript fetches segments over XHR, appends them to a
`SourceBuffer`, and points the `<video>` element at a `blob:` URL backed by an
in-memory buffer. Scraping the DOM finds a blob URL that means nothing outside
that page's JS context.

So the primary detector is **network observation**, not DOM inspection. The DOM
scan is a secondary detector, useful only for old-style progressive pages where
`<video src="…mp4">` is literally true.

## Components

```
┌─────────────────────────── Browser ───────────────────────────┐
│                                                                │
│  Content script ──── DOM scan ────┐                            │
│                                    ├──> Media Registry         │
│  Service worker ─── webRequest ───┘    (per-tab, persisted)    │
│         │                                      │               │
│         │                                      v               │
│         │                            Manifest Parser           │
│         │                            (HLS / DASH / direct)     │
│         v                                      v               │
│    Popup UI  <────────────────────────  Variant list           │
│         │ user picks variant                                   │
│         v                                                      │
│    Download Engine (service worker + offscreen document)       │
│         v                                                      │
│    Segments in OPFS                                            │
└─────────┼──────────────────────────────────────────────────────┘
          │ native messaging (JSON, 4-byte LE length prefix, stdio)
          v
┌──── Native host (Go) ────┐
│  ffmpeg -c copy remux    │──> final file on disk
└──────────────────────────┘
```

### Why an offscreen document

MV3 service workers have no DOM and are terminated aggressively when idle. Any
work that needs `DOMParser` (the DASH manifest is XML), `Blob`, or
`URL.createObjectURL` has to live in an offscreen document. Long-lived download
work lives there too, so a worker eviction does not tear it down mid-transfer.

### Why a native host

Two things are impractical inside the sandbox:

1. **MPEG-TS → MP4 remuxing.** HLS commonly ships MPEG-TS segments. Concatenated
   TS is playable by some players but is not an MP4, and converting it in JS is
   slow enough to be unusable on long videos.
2. **Interleaving separate audio and video tracks.** DASH almost always ships
   audio and video as separate Representations. Concatenating them produces two
   files, not one playable one. Muxing is a real job for a real muxer.

The host is a small Go binary that shells out to a _system_ ffmpeg. We do not
bundle ffmpeg and we do not link libav.

### Why OPFS

Segments stage to the Origin Private File System rather than memory so that a
multi-gigabyte download does not OOM the extension. It also survives service
worker eviction, which is what makes resume possible.

### MV3 on both browsers

Both targets build Manifest V3. Firefox MV3 has no service workers — it uses a
non-persistent event page — so the background entrypoint must not assume a
`ServiceWorkerGlobalScope`. WXT papers over the manifest differences; the code
has to stay honest about the runtime differences.

## Decisions with teeth

### Protected content is refused, not worked around _(M2)_

`packages/manifests/src/protection.ts` is a hard guard that runs during parsing.
When it returns `{ protected: true }` the item cannot be downloaded, and there is
deliberately no override flag anywhere in the codebase. The refusal set is
specified in `PLAN.md` §5.5.

`AES-128` with `KEYFORMAT=identity` is **also refused**, even though it is
frequently plain access control rather than DRM and other open-source tools
handle it. The line between the two is jurisdiction-dependent, and this is a
portfolio project — the value of getting that call exactly right is far lower
than the cost of getting it wrong. Refusing is the cheap, defensible option.

### The XML parser is ours _(M2)_

DASH manifests are XML, and there are three obvious ways to parse them. We use
none of them:

- **`DOMParser`** does not exist in an MV3 service worker. Depending on it would
  push every DASH parse through an offscreen document — a lot of plumbing to
  avoid ~200 lines, and it would put a message hop in the middle of the parser.
- **An XML library** would break the dependency-free rule for
  `packages/manifests`, which exists so the load-bearing correctness surface can
  be tested and reasoned about in isolation.
- **Regex** is explicitly forbidden by the plan, and rightly: it cannot track
  quoting, comments or CDATA, which is where the bugs live.

So `src/dash/xml.ts` is a hand-written scanner covering the subset MPD uses. It
does not do DTDs, entity declarations or namespace resolution — prefixes stay on
the name verbatim, which is what the MPD parser wants anyway (`cenc:pssh`).

### Purity is enforced by the type checker, not by convention _(M2)_

`packages/manifests` compiles with `lib: ["ES2023"]` and `types: []`. With
neither `DOM` nor `node` in scope, `fetch`, `document`, `Buffer` and `fs` are not
merely discouraged — they do not typecheck. The single global the parsers do need
is declared explicitly in `src/globals.d.ts`. Tests read fixtures off disk, so
they are checked under a separate `tsconfig.test.json` that does include Node.

### The guard reads the whole manifest _(M2)_

Two decisions in `protection.ts` that are easy to get wrong the other way:

- **It scans the entire MPD, not the period v1 would download.** Protection
  declared in a later period is still protection.
- **It reports the most informative reason, not the first one found.** Manifests
  routinely declare generic `mp4protection` before the element that names the key
  system, so document order would consistently surface the less useful message.
  The ranking chooses only _between refusals_; it cannot turn one into an allow,
  and a test pins that.

### No site-specific code

Generic protocol handling only. A site that does not work is a documented
limitation, not a patch target. No commercial service is named anywhere in this
repository, including in tests and fixtures.

### Request context is a first-class input

Many CDNs 403 a segment request that lacks an original `Referer`, `Origin`, or a
bearer/token header. Capturing that context at detection time — and replaying
only the headers the player actually sent — is the difference between "detection
works, download fails" and a working tool. It is captured into `RequestContext`,
stored with the registry entry, and threaded through the engine. HLS child
playlists and segments first use a MAIN-world bridge in the original player
frame, then fall back to an exact-URL background replay.

Cookie values are deliberately **not** captured or persisted. For ordinary
requests the browser attaches them itself. For an embedded Chromium player,
Sluice stores only the non-secret CHIPS partition key, looks up the matching
ordinary and partitioned cookies when each request starts, and applies that
ephemeral header to the exact manifest or segment URL. This preserves the
player's cookie context without creating a credential store inside Sluice.

### Detection state is not a `MediaItem` _(M1)_

The registry holds `DetectedMedia`, not the `MediaItem` of PLAN §5.1. A
`MediaItem` carries `variants` and a `ProtectionStatus`, and neither is knowable
before the manifest has been fetched and parsed. Filling in
`protection: { protected: false }` at detection time would assert something we
have not checked, on the one question where guessing is unacceptable. M2 upgrades
a `DetectedMedia` into a `MediaItem` once it has actually parsed the manifest.

### Suppressing segments without parsing anything _(M1)_

A playing stream issues thousands of segment requests. If each became a registry
entry the popup would be useless, so detection filters them two ways:

1. **Unambiguous extensions** — `.ts`, `.m4s`, `.cmfv`, `.cmfa`, `.cmft` are only
   ever segments. `.mp4`, `.m4a` and `.aac` are excluded from this list because
   they are genuinely ambiguous.
2. **Siblings of a known manifest** — a progressive candidate whose directory is
   at or below a manifest already registered for that tab is an fMP4 segment, not
   a standalone file. This only applies to progressive candidates: master and
   media playlists legitimately share a directory, and the filter must not
   swallow the media playlist.

The second rule is a heuristic and can in principle hide a real progressive file
that happens to sit beside a manifest. That trade is deliberate — a missing entry
is a documented limitation; hundreds of bogus segment entries are a broken tool.

### The decision logic is separable from the browser

`lib/detect.ts`, `lib/registry.ts` and `lib/pipeline.ts` contain no `browser.*`
calls and no clock — time is injected. The background entrypoint is the thin
layer that binds browser events to them. This is what lets the M1 acceptance
criteria be proven by replaying a real player's request sequence against a local
corpus server, rather than by clicking around a browser and trusting the result.

## Package boundaries

| Package              | Rule                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------- |
| `packages/manifests` | Pure and dependency-free. No `fetch`, no `chrome.*`. Text in, data model out.                           |
| `packages/engine`    | Transport-agnostic. No `chrome.*`. Takes an injected fetcher and store so it is testable in plain Node. |
| `extension`          | The only place that touches browser APIs.                                                               |
| `native-host`        | The only place that touches the filesystem or spawns processes.                                         |

These boundaries exist so the two load-bearing correctness surfaces — manifest
parsing and download scheduling — are testable without a browser.
