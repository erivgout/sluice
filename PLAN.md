# Project Plan — `openvdh`: An Open-Source Browser Video Downloader

> **Audience:** Claude Code (or another agentic coding tool) executing this plan.
> **Working style:** Build milestone by milestone. Do not start milestone N+1 until
> N's acceptance criteria pass. Commit at each milestone boundary.

---

## 1. What we're building

A browser extension (Chrome + Firefox, Manifest V3) that detects media on web pages,
enumerates available quality variants, downloads the underlying segments, and produces a
single playable file on disk. A companion native binary handles remuxing via ffmpeg,
because the browser sandbox can't.

This is a learning/portfolio project. Correctness, readable architecture, and test
coverage matter more than site coverage breadth.

### 1.1 In scope

- Progressive media detection (`<video>`, `<audio>`, `<source>`, direct `.mp4`/`.webm`/`.mp3` responses)
- HLS (`.m3u8`) master + media playlist parsing, variant selection, segment enumeration
- DASH (`.mpd`) manifest parsing, Representation selection, separate audio/video tracks
- Parallel segment download with retry, backoff, and resume
- Request-context replication (cookies, `Referer`, `Origin`, custom auth headers)
- Native messaging host wrapping ffmpeg for remux (`-c copy`) and optional transcode
- Degraded no-native-host mode: in-memory concatenation + `chrome.downloads` for simple cases
- Popup UI listing detected media with quality/size/duration, and a downloads queue view

### 1.2 Explicitly out of scope — do not implement

- **Any DRM circumvention.** If a DASH manifest contains `<ContentProtection>` elements or
  a Widevine/PlayReady/FairPlay PSSH box, or an HLS playlist declares `SAMPLE-AES` /
  `EXT-X-SESSION-KEY` with an EME-backed key system, the pipeline must **refuse the item**
  and surface a clear "protected content — not supported" state in the UI. Write this as a
  hard guard in the manifest parser with tests, not as a UI-layer check.
- Site-specific scrapers or per-site hacks. Generic protocol handling only. A site that
  doesn't work is a documented limitation, not a patch target.
- Account login, credential storage, or proxying.
- Telemetry or analytics of any kind.
- Bundling ffmpeg binaries in the repo. The native host locates a system ffmpeg or the user
  points at one.

### 1.3 Non-goals for v1

Live stream capture, subtitle/caption extraction, playlist-of-videos batch mode,
chapters/metadata embedding. Note them as `FUTURE.md` items; don't build them.

---

## 2. Architecture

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
│         │                                      │               │
│         v                                      v               │
│    Popup UI  <────────────────────────  Variant list           │
│         │                                                      │
│         │ user picks variant                                   │
│         v                                                      │
│    Download Engine (in service worker + offscreen doc)         │
│         │  parallel segment fetch, retry, resume               │
│         v                                                      │
│    Segments in OPFS / IndexedDB                                │
│         │                                                      │
└─────────┼──────────────────────────────────────────────────────┘
          │ native messaging (JSON, 4-byte LE length prefix, stdio)
          v
┌──── Native host (Go) ────┐
│  job queue               │
│  ffmpeg -c copy remux    │──> final file on disk
│  progress -> stdout      │
└──────────────────────────┘
```

### 2.1 Why each piece exists

- **webRequest observation, not DOM scraping, is the primary detector.** Modern players use
  Media Source Extensions: the `<video>` element's `src` is a `blob:` URL backed by an
  in-memory buffer. There is no file URL in the DOM. The only reliable signal is the network
  traffic. DOM scan is a secondary detector for old-style progressive sites.
- **Offscreen document** exists because MV3 service workers have no DOM and are killed
  aggressively. Long-lived download work and any `Blob`/`URL.createObjectURL` usage lives there.
- **Native host** exists because MPEG-TS→MP4 remuxing and audio/video track interleaving are
  not feasible in-sandbox at usable speed. DASH almost always ships audio and video as
  separate Representations; you cannot produce a playable file without muxing them.
- **OPFS (Origin Private File System)** for segment staging rather than memory, so a 4 GB
  download doesn't OOM the extension.

---

## 3. Tech stack

| Layer | Choice | Rationale |
|---|---|---|
| Extension framework | [WXT](https://wxt.dev) | Handles MV3 + cross-browser manifest generation, HMR, entrypoint conventions. Much less yak-shaving than raw Vite + CRXJS. |
| Language | TypeScript, `strict: true` | Non-negotiable. `noUncheckedIndexedAccess` on. |
| UI | Preact + Tailwind | Small bundle; popup should be <100 KB. React is fine if you prefer. |
| Manifest parsing | Own implementation, in `packages/manifests` | This is the interesting part of the project — don't import `m3u8-parser`. Do use it as a cross-check oracle in tests (dev dependency only). |
| Native host | Go 1.22+ | Single static binary per platform, trivial cross-compilation, good stdio handling. |
| Muxing | System ffmpeg, invoked as subprocess | Do not link libav. |
| Tests | Vitest (TS), `go test` (Go) | |
| Package manager | pnpm workspaces | |

---

## 4. Repository layout

```
openvdh/
├── README.md
├── PLAN.md                     # this file
├── FUTURE.md
├── LICENSE                     # GPL-3.0 (see §9)
├── pnpm-workspace.yaml
├── packages/
│   ├── manifests/              # pure, dependency-free HLS + DASH parsers
│   │   ├── src/
│   │   │   ├── hls/            # lexer, playlist parser, variant model
│   │   │   ├── dash/           # MPD XML parser, Period/AdaptationSet/Representation
│   │   │   ├── protection.ts   # DRM detection guard  <-- security-critical
│   │   │   └── types.ts        # shared MediaItem / Variant / Segment types
│   │   └── test/fixtures/      # real-world manifests, sanitized, committed
│   └── engine/                 # download orchestration, transport-agnostic
│       ├── src/
│       │   ├── scheduler.ts    # concurrency, retry, backoff
│       │   ├── store.ts        # OPFS segment staging
│       │   └── job.ts          # serializable job state machine
│       └── test/
├── extension/
│   ├── entrypoints/
│   │   ├── background.ts       # service worker: webRequest, registry, job driver
│   │   ├── content.ts          # DOM scan
│   │   ├── offscreen/          # DOM-requiring work
│   │   └── popup/              # UI
│   ├── wxt.config.ts
│   └── public/
├── native-host/
│   ├── main.go                 # stdio protocol loop
│   ├── protocol/               # message types, framing
│   ├── ffmpeg/                 # invocation, progress parsing
│   ├── install/                # per-OS manifest registration
│   └── main_test.go
└── docs/
    ├── protocol.md             # native messaging wire format
    └── architecture.md
```

---

## 5. Key specifications

Read these before writing code in the relevant milestone.

### 5.1 Core data model (`packages/manifests/src/types.ts`)

```ts
type MediaItem = {
  id: string;                  // stable hash of (tabId, manifestUrl)
  kind: 'progressive' | 'hls' | 'dash';
  pageUrl: string;
  manifestUrl: string;
  title: string | null;        // best-effort from page <title> / og:title
  variants: Variant[];
  protection: ProtectionStatus;
  requestContext: RequestContext;
};

type Variant = {
  id: string;
  contentType: 'video' | 'audio' | 'muxed';
  codec: string | null;        // e.g. 'avc1.640028'
  width: number | null;
  height: number | null;
  bandwidth: number | null;    // bits/s
  durationSec: number | null;
  estimatedBytes: number | null;
  segments: Segment[] | 'lazy'; // media playlists may need a second fetch
  initSegment: Segment | null;  // EXT-X-MAP / DASH <Initialization>
};

type Segment = {
  url: string;
  byteRange: { offset: number; length: number } | null;
  durationSec: number | null;
  sequence: number;
};

type ProtectionStatus =
  | { protected: false }
  | { protected: true; scheme: string; reason: string };

type RequestContext = {
  referer: string | null;
  origin: string | null;
  userAgent: string | null;
  extraHeaders: Record<string, string>; // captured auth/token headers
  cookieStoreId: string | null;         // for Firefox containers
};
```

### 5.2 Detection rules (background service worker)

Register `chrome.webRequest.onBeforeSendHeaders` and `onHeadersReceived` with
`urls: ['<all_urls>']`, extraInfoSpec `['requestHeaders']` / `['responseHeaders']`.

Classify a response as a media candidate when **any** of:

- `Content-Type` matches `application/vnd.apple.mpegurl`, `application/x-mpegurl`,
  `audio/mpegurl` → HLS
- `Content-Type` matches `application/dash+xml` → DASH
- `Content-Type` matches `^(video|audio)/` **and** `Content-Length` > 512 KB → progressive
- URL path ends `.m3u8` / `.mpd` regardless of `Content-Type` (many CDNs send `text/plain`)

**Capture the request context at detection time.** Store `Referer`, `Origin`, `User-Agent`,
and any header whose name matches `/^(authorization|x-.*token.*|x-.*auth.*|x-api-key)$/i`.
Many CDNs 403 without these. This is the single most common cause of "detection works,
download fails" — treat it as a first-class requirement, not an afterthought.

Deduplicate: segment requests (`.ts`, `.m4s`) from an already-known manifest must not create
new registry entries. Key the registry by tab; clear on tab close and on main-frame navigation.

### 5.3 HLS parser requirements

Write a proper line-oriented parser, not regex soup. Handle:

- Master playlist: `EXT-X-STREAM-INF` (BANDWIDTH, RESOLUTION, CODECS, AUDIO group),
  `EXT-X-MEDIA` (alternate audio/subtitle renditions)
- Media playlist: `EXTINF`, `EXT-X-TARGETDURATION`, `EXT-X-MEDIA-SEQUENCE`,
  `EXT-X-BYTERANGE`, `EXT-X-MAP`, `EXT-X-DISCONTINUITY`, `EXT-X-ENDLIST`
- Relative URI resolution against the playlist's own URL (not the page URL)
- `EXT-X-BYTERANGE` with omitted offset → continues from previous segment's end
- Absent `EXT-X-ENDLIST` → live stream → mark unsupported in v1
- `EXT-X-KEY` / `EXT-X-SESSION-KEY`: see §5.5

Two-stage fetch: a master playlist gives variants with `segments: 'lazy'`; resolve the chosen
variant's media playlist only when the user picks it.

### 5.4 DASH parser requirements

Parse the MPD XML (use `DOMParser` in the offscreen doc, or a small XML lib — do not regex XML).

- `<Period>` → `<AdaptationSet>` (one per media type) → `<Representation>`
- `<SegmentTemplate>` with `$Number$`, `$Time$`, `$RepresentationID$`, `$Bandwidth$`
  substitution, plus `<SegmentTimeline>` when present
- `<SegmentList>` and `<SegmentBase>` + `<Initialization sourceURL range=...>`
- `<BaseURL>` inheritance down the element tree
- Multi-period manifests: v1 may take Period 0 only, but **must detect and warn** rather than
  silently truncating
- Audio and video Representations are separate → a "1080p" user selection means two download
  streams that ffmpeg later muxes

### 5.5 Protection guard (`protection.ts`) — security-critical

This module decides what we refuse. Implement it first in Milestone 2 and test it hard.

**Hard refuse** (return `{ protected: true }`, block download, show "protected content"):

- DASH: any `<ContentProtection>` element present
- DASH: any `pssh` box / `cenc:pssh` element
- HLS: `EXT-X-KEY` or `EXT-X-SESSION-KEY` with `METHOD=SAMPLE-AES` or `SAMPLE-AES-CTR`
- HLS: `KEYFORMAT` attribute present and not `identity` (i.e. `urn:uuid:edef8ba9-...` Widevine,
  `com.apple.streamingkeydelivery` FairPlay, etc.)

**Also refuse in v1, for simplicity:** `METHOD=AES-128` with `KEYFORMAT=identity`. This form is
frequently just access control rather than DRM, and other open-source tools handle it — but the
line is jurisdiction-dependent and not worth blurring in a portfolio project. Refuse it, document
the decision in `docs/architecture.md`, and move on.

Never add a "force download anyway" override for protected items.

### 5.6 Download engine

- Concurrency: default 6 in-flight segment requests, configurable 1–16
- Retry: 4 attempts, exponential backoff with jitter, base 500 ms
- Treat 403/401 as fatal-for-this-item (context replication failed) — don't burn retries
- Range requests when `byteRange` present
- Write each segment to OPFS under `jobs/{jobId}/{trackId}/{sequence}.bin` as it lands
- Persist job state to `chrome.storage.local` after every N segments so a service worker
  eviction doesn't lose progress; on worker restart, scan for incomplete jobs and resume
- Progress = completed segments / total segments (byte-accurate progress is a lie for HLS
  since you don't know sizes up front; don't fake it)

### 5.7 Native messaging protocol (`docs/protocol.md`)

Framing: 4-byte little-endian uint32 length, then that many bytes of UTF-8 JSON. Both directions.
Chrome caps a single message at 1 MB — never send media bytes over stdio. Send **file paths**;
the host reads from disk.

Extension → host:

```jsonc
{ "type": "hello", "version": "1.0.0" }
{ "type": "probe" }                       // -> ffmpeg availability + version
{ "type": "mux",
  "jobId": "…",
  "inputs": [
    { "path": "/tmp/openvdh/…/video.ts", "kind": "video" },
    { "path": "/tmp/openvdh/…/audio.m4a", "kind": "audio" }
  ],
  "container": "mp4",
  "transcode": null,                       // or { "vcodec": "libx264", "crf": 23 }
  "outputPath": "/home/u/Downloads/title.mp4"
}
{ "type": "cancel", "jobId": "…" }
```

Host → extension:

```jsonc
{ "type": "ready", "hostVersion": "1.0.0", "ffmpeg": { "found": true, "version": "6.1.1" } }
{ "type": "progress", "jobId": "…", "percent": 42.5, "speed": "1.8x" }
{ "type": "done", "jobId": "…", "outputPath": "…", "bytes": 184320000 }
{ "type": "error", "jobId": "…", "code": "FFMPEG_EXIT", "message": "…", "detail": "…" }
```

Host implementation notes:

- Default to `-c copy`. Only transcode when explicitly requested.
- Parse progress from `ffmpeg -progress pipe:1 -nostats` (key=value lines), not stderr scraping.
- Sanitize `outputPath`: reject paths containing `..`, reject writes outside a configured
  allow-list of directories (default: the OS Downloads dir). Never pass user strings to a shell —
  use `exec.Command` with an argv slice.
- Concatenating HLS segments: write a concat demuxer list file rather than shelling a giant
  `concat:` string, which blows past argv limits on long videos.
- Clean up staged segments on success; leave them on failure for debugging.

Registration: the host binary needs a JSON manifest installed at an OS-specific path
(`~/.config/google-chrome/NativeMessagingHosts/`, `~/Library/Application Support/Mozilla/NativeMessagingHosts/`,
Windows registry key under `HKCU\Software\Google\Chrome\NativeMessagingHosts\`). Ship
`openvdh-host install` / `uninstall` subcommands that do this. This is the #1 support burden of
projects like this — make it a first-class command with clear error messages, not a README shell snippet.

### 5.8 No-native-host fallback

If `probe` fails, the extension stays usable for:

- Progressive files → straight to `chrome.downloads.download()`
- HLS with a single muxed track and `.mp4`/`fMP4` segments → concatenate in the offscreen doc
  and download

Everything else shows an actionable "install the companion app" state with the exact reason.
Never silently produce a broken file.

---

## 6. Milestones

Each milestone ends with: tests green, `README` section updated, one commit.

### M0 — Scaffold

pnpm workspace, WXT extension that builds for Chrome and Firefox, Go module, CI (GitHub Actions:
lint + test + build both targets). Empty popup that says hello.

**Accept:** `pnpm build` produces loadable unpacked extensions for both browsers; `go build` succeeds; CI green.

### M1 — Detection

webRequest listeners, media registry, per-tab lifecycle, badge count, popup lists raw detected
URLs with content type. No parsing yet.

**Accept:** Loading a page with an HTML5 video and a page with an HLS player each produce correct
registry entries. Segment requests don't create duplicates. Navigating away clears the tab's registry.

### M2 — Manifest parsing + protection guard

`packages/manifests` complete for HLS and DASH. Protection guard implemented and tested.
Popup shows real variants (resolution, bitrate, duration, codec).

**Accept:** ≥25 committed fixture manifests parse correctly, including at least 5 real-world
DASH manifests with `SegmentTemplate` + `SegmentTimeline`. Every protection-guard branch has a
test. Cross-check against `m3u8-parser`/`mpd-parser` in a separate test file.

### M3 — Download engine

`packages/engine`: scheduler, OPFS staging, retry, resume, cancel. Downloads segments to OPFS and
reports progress. Still no muxing — output is a directory of segments.

**Accept:** A 500-segment HLS stream downloads fully. Killing the service worker mid-download
(via `chrome://serviceworker-internals`) and reopening the popup resumes rather than restarts.
Cancel cleans up OPFS.

### M4 — Native host

Go binary, protocol loop, ffmpeg probe + mux, progress reporting, install/uninstall subcommands
for macOS, Linux, Windows.

**Accept:** `go test ./...` covers framing round-trip and path sanitization. `openvdh-host install`
works on your dev OS; the extension's `probe` returns ffmpeg version. Manual mux of staged segments
produces a playable MP4.

### M5 — End-to-end

Wire M3 → M4. Full flow: detect → pick variant → download → mux → file in Downloads. Downloads
queue UI with progress, cancel, retry, open-folder.

**Accept:** A DASH source with separate audio/video produces one MP4 with both streams, verified
via `ffprobe` in a test. Fallback mode works with the host uninstalled.

### M6 — Hardening + release

Error taxonomy with actionable messages, settings page (concurrency, output dir, filename
template), i18n scaffolding (en only), `docs/`, screenshots, GPL-3.0 headers, GitHub release
workflow that attaches host binaries for 3 OSes.

**Accept:** Fresh-clone → README instructions → working install, performed from a clean VM or
container. No unhandled promise rejections in the service worker console during a full run.

---

## 7. Testing strategy

**Do not test against third-party websites.** It's flaky, rude, and unshippable in CI.
Instead, generate your own test corpus in M0:

```bash
ffmpeg -f lavfi -i testsrc=duration=60:size=1280x720:rate=30 \
       -f lavfi -i sine=frequency=440:duration=60 \
       -c:v libx264 -c:a aac \
       -f hls -hls_time 4 -hls_playlist_type vod \
       -hls_segment_filename 'seg_%03d.ts' test.m3u8
```

Do the same with `-f dash` for DASH, and produce a multi-bitrate master with `-var_stream_map`.
Serve the output from a tiny Node static server in tests. This gives deterministic, license-clean
integration tests that exercise the real pipeline end to end.

Fixture manifests for parser unit tests should be committed as text files with a comment header
noting what edge case each one covers. Sanitize hostnames and tokens before committing.

---

## 8. Delegation guidance for the executing agent

- **Bulk mechanical work** — scaffolding, type definitions, boilerplate CRUD across files,
  fixture generation, mechanical refactors: hand to `gpt-5.5` via `codex exec`. It's cheap
  and this work is spec-clear.
- **Manifest parsers, protection guard, download scheduler, native host protocol** — these are
  the load-bearing correctness surfaces. Do them with a high-intelligence model directly
  (`fable-5`), not delegated.
- **Popup and settings UI, error message copy, README** — taste-sensitive. `fable-5` or
  `opus-4.8`.
- **Reviews** at each milestone boundary: `fable-5` or `opus-4.8` for the primary review,
  optionally `codex review` with `gpt-5.5` as an independent second pass. Review M2's protection
  guard and M4's path sanitization with extra scrutiny — those are the two places where a bug
  is a real problem rather than an inconvenience.
- If delegated output doesn't meet the bar, redo it with a smarter model rather than patching it.

---

## 9. Licensing and positioning

- **License: GPL-3.0.** It's the norm for this software category, and it prevents someone
  wrapping your work in an adware installer.
- README must state plainly: this tool does not circumvent DRM, and users are responsible for
  respecting the terms of service and copyright of the sites they use it on. Don't be preachy
  about it — one short paragraph.
- Do not name, list, or target specific commercial streaming services anywhere in the repo,
  including in tests, docs, or marketing copy. Describe capabilities in protocol terms
  ("HLS and DASH sources") instead.
- Expect Chrome Web Store friction if you ever publish; the store's policies on downloader
  extensions shift. Distributing as an unpacked/self-hosted extension plus a Firefox AMO listing
  is the lower-friction path. Note this in the README rather than designing around it.

---

## 10. First actions

1. Read this file fully before writing code.
2. Scaffold M0. Do not skip ahead to the interesting parser work.
3. Generate the ffmpeg test corpus in M0 and commit the generation script — every later
   milestone depends on it.
4. Open a `DECISIONS.md` and log any deviation from this plan with a one-line rationale.
