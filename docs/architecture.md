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

### No site-specific code

Generic protocol handling only. A site that does not work is a documented
limitation, not a patch target. No commercial service is named anywhere in this
repository, including in tests and fixtures.

### Request context is a first-class input _(M1)_

Many CDNs 403 a segment request that lacks the original `Referer`, `Origin`, or a
bearer/token header. Capturing that context at detection time — and replaying it
on every segment fetch — is the difference between "detection works, download
fails" and a working tool. It is captured into `RequestContext`, stored with the
registry entry, and threaded through the engine.

## Package boundaries

| Package              | Rule                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------- |
| `packages/manifests` | Pure and dependency-free. No `fetch`, no `chrome.*`. Text in, data model out.                           |
| `packages/engine`    | Transport-agnostic. No `chrome.*`. Takes an injected fetcher and store so it is testable in plain Node. |
| `extension`          | The only place that touches browser APIs.                                                               |
| `native-host`        | The only place that touches the filesystem or spawns processes.                                         |

These boundaries exist so the two load-bearing correctness surfaces — manifest
parsing and download scheduling — are testable without a browser.
