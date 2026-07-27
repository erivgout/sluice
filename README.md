# sluice

A browser extension that detects media on the pages you visit, lists the quality
variants that are actually available, downloads the underlying segments, and
produces a single playable file — with a small native companion that handles
remuxing via ffmpeg, because the browser sandbox can't.

Chrome and Firefox, Manifest V3.

> **Status: feature complete (milestone 6 of 6).** The full path works —
> detect, parse, download, remux, file on disk. 439 automated tests, including an
> end-to-end run that ffprobes the output. See [DECISIONS.md](DECISIONS.md) for
> every deviation from [PLAN.md](PLAN.md), and **[What has not been
> verified](#what-has-not-been-verified)** below for the honest gaps.

## What it does

- Detects **HLS** (`.m3u8`), **DASH** (`.mpd`) and **progressive** (`.mp4`,
  `.webm`, `.mp3`) media by observing network traffic — not by scraping the DOM,
  because modern players hide behind `blob:` URLs and Media Source Extensions.
- Parses master and media playlists itself and shows you the real variant list:
  resolution, bitrate, codec, duration.
- Downloads segments in parallel with retry, backoff and resume, staging to OPFS
  so a large download doesn't exhaust memory.
- Replays the original request context (cookies, `Referer`, `Origin`,
  `User-Agent`, client hints, fetch metadata, and auth headers) on every
  manifest and segment fetch, which is what most "detected it but the download
  403s" failures come down to.
- Hands the staged segments to a native host that remuxes them with
  `ffmpeg -c copy` into one file.

## What it deliberately does not do

**It does not circumvent DRM.** If a DASH manifest carries a `ContentProtection`
element or a PSSH box, or an HLS playlist declares `SAMPLE-AES` or a non-identity
`KEYFORMAT`, the item is refused at parse time and shown as protected. There is
no override flag, and adding one is not a welcome contribution. See
[docs/architecture.md](docs/architecture.md) for the full refusal set and the
reasoning.

You are responsible for respecting the terms of service and copyright of the
sites you use this on.

It also contains no telemetry, no analytics, no accounts, and no site-specific
code. A site that doesn't work is a documented limitation, not a patch target.

## Settings

Right-click the toolbar icon → **Options**, or `chrome://extensions` → Details →
Extension options.

| Setting            | Default                   | Notes                                                                 |
| ------------------ | ------------------------- | --------------------------------------------------------------------- |
| Parallel downloads | 6                         | 1–16. More is faster up to the point the CDN starts rate-limiting.    |
| Filename           | `{title}`                 | `{title}`, `{height}`, `{date}`. Unknown placeholders are left alone. |
| Output folder      | browser's download folder | Must be inside the companion app's allow-list, or it is refused.      |
| Warn without host  | on                        | Warn before starting a download that will need the companion app.     |

## Repository layout

```
packages/manifests/   HLS + DASH parsers and the protection guard. Pure, no deps.
packages/engine/      Download scheduler, OPFS staging, job state machine.
extension/            WXT + Preact extension: background, content script, popup.
native-host/          Go binary: stdio protocol, ffmpeg invocation, installer.
scripts/              Test-corpus and icon generation.
docs/                 Wire protocol and architecture notes.
```

## Development

Requires Node 20+, [pnpm](https://pnpm.io), Go 1.22+, and ffmpeg on `PATH`.

```bash
pnpm install
```

Run the extension with hot reload:

```bash
pnpm dev
```

Build loadable unpacked extensions for both browsers:

```bash
pnpm build:chrome && pnpm build:firefox
```

Output lands in `extension/.output/chrome-mv3/` and
`extension/.output/firefox-mv3/`. See [Loading it](#loading-it) below.

## Loading it

Every Chromium browser uses the `chrome-mv3` build — Chrome, **Brave**, Edge,
Vivaldi, and Chromium itself.

**Brave** (and Chrome, Edge, Vivaldi):

1. Go to `brave://extensions` — `chrome://extensions` on the others.
2. Turn on **Developer mode**, top right.
3. **Load unpacked** → select `extension/.output/chrome-mv3/`.
4. Copy the **ID** from the extension's card. The next step needs it.

**Firefox:** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on**
→ pick `extension/.output/firefox-mv3/manifest.json`. Firefox forgets temporary
add-ons when it restarts.

Then register the companion app with the id you copied:

```bash
cd native-host && go build -o sluice-host . && ./sluice-host install --chrome-id <id>
```

YouTube support also requires
[yt-dlp](https://github.com/yt-dlp/yt-dlp/releases) beside the companion
binary (for Windows, `native-host/yt-dlp.exe`) or available on `PATH`. Set
`SLUICE_YTDLP` to an explicit executable path when needed. Sluice passes only
YouTube-domain cookies for the active browser session, keeps them in a temporary
file for the duration of the download, and removes that file afterward.

**Restart the browser afterwards** — it only reads the native messaging
registration at startup. `install` prints a line per browser, so you can see
whether Brave was actually picked up:

```
  ok       Brave            HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\dev.sluice.host
```

If Brave says `skipped`, it is either not installed where the host looked, or you
did not pass `--chrome-id`. Use `--browser brave` to work on it alone.

To check the extension can actually reach the host, open the popup: the footer
says either "Companion app ready · ffmpeg <version>" or exactly what is wrong.

Tests, types and lint:

```bash
pnpm test && pnpm typecheck && pnpm lint
```

Native host:

```bash
cd native-host && go test ./... && go build .
```

### Test corpus

We never test against third-party websites — it's flaky, rude and unshippable in
CI. Instead the test suite runs against synthetic HLS, DASH and progressive
sources generated locally with ffmpeg:

```bash
pnpm corpus
```

This writes `test-corpus/` (gitignored; the generation script is the committed
source of truth). Each target exists to exercise a specific parser edge case —
byte ranges, `EXT-X-MAP` init segments, alternate audio groups, `SegmentTimeline`
— and says so in `scripts/gen-test-corpus.mjs`.

Integration tests serve the corpus over real HTTP with
`scripts/corpus-server.mjs`, so detection is exercised against real
`Content-Type` and `Content-Length` headers rather than ones a test author
imagined. Those tests **skip themselves when the corpus is absent**, so run
`pnpm corpus` before trusting a green local run; CI generates it and then asserts
it exists.

You can also browse the corpus by hand:

```bash
node scripts/corpus-server.mjs
```

The Chromium binding layer has a real Brave smoke test:

```bash
pnpm build:chrome
pnpm test:browser
```

It launches an isolated Brave profile with the production extension loaded,
requests the synthetic corpus, verifies detection and badge state, exercises the
popup and options page, detects a real YouTube watch page, probes ffmpeg and
yt-dlp through the native host, downloads an fMP4 through the
offscreen-document path, and checks the saved file with ffprobe. The normal
browser profile and download directory are not touched. Set `SLUICE_BRAVE` to a
full `brave.exe` path when Brave is installed somewhere nonstandard.

### Icons

`pnpm icons` regenerates `extension/public/icon/*.png` from the analytic shape
definition in `scripts/generate-icons.mjs`. The PNGs are committed so a fresh
clone builds without running it.

## Installing the native host

The companion binary does the remuxing. Build it, then register it:

```bash
cd native-host && go build -o sluice-host .
```

```bash
./sluice-host install --chrome-id <your-extension-id>
```

Registers with every browser it finds: Chrome, **Brave**, Edge, Vivaldi,
Chromium and Firefox. Each Chromium fork keeps its native messaging registration
in its own location, so they are separate targets — registering for "Chromium"
does not cover Brave.

Find the extension id at `brave://extensions` / `chrome://extensions` with
Developer mode on. Firefox needs no id — it is matched by the extension's own
gecko id. Chromium browsers are **skipped without `--chrome-id`**, because a
manifest with no allowed origins installs cleanly and then never works, which is
a worse outcome than not installing it.

`./sluice-host uninstall` removes every registration. `./sluice-host probe`
reports whether ffmpeg and yt-dlp can be found and where output is allowed to
go. If either is somewhere unusual, set `SLUICE_FFMPEG` or `SLUICE_YTDLP` to
its full path.

The host will only write inside your Downloads directory. Paths are rejected if
they are relative, contain `..`, or resolve — through symlinks — to anywhere
outside that allow-list. The wire protocol is specified in
[docs/protocol.md](docs/protocol.md).

Without the host the extension still works in a degraded mode: progressive files
download directly, and single-track fMP4 or MP4 HLS is concatenated in-browser.
Anything needing a real mux shows an actionable "install the companion app"
message rather than producing a broken file.

## Verification scope

Stated plainly, because automated coverage and platform coverage are different
claims:

- **The Chromium binding layer is verified in Brave on Windows.** The smoke test
  runs `webRequest`, `storage.session`, the action badge, popup/options UI,
  native messaging, the offscreen document, `chrome.downloads`, and ffprobe
  against an isolated profile. Its screenshots are written under
  `extension/.output/browser-smoke/`.
- **The install flow was verified on Windows only.** `install`/`uninstall` were
  run for real against all four browser families there, and the registry was
  confirmed clean afterwards. The macOS and Linux manifest paths are unit-tested
  against a temporary home directory, not exercised on those systems.
- **CI has never run.** The workflows are valid YAML and every step in them has
  been run locally, but there is no remote to push to.

## Distribution

Chrome Web Store policy on downloader extensions moves around, so the intended
distribution path is a self-hosted unpacked/CRX build plus a Firefox AMO listing.
This is a note about reality, not something the architecture is designed around.

## License

[GPL-3.0-or-later](LICENSE).
