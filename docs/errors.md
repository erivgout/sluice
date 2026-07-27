# Error taxonomy

Every failure the user can see, what actually causes it, and what they can do.

The rule this table exists to enforce: **an error message names the thing that is
wrong, not the layer that noticed.** "Install the companion app" is the wrong
advice when the companion app is installed and ffmpeg is what is missing, and
"download failed" is the wrong summary when every segment is on disk and only the
remux failed.

## Detection and parsing

| Condition                      | Shown as                                                 | Cause and remedy                                                                                                                              |
| ------------------------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Manifest declares DRM          | Protected content — not supported, plus scheme           | The manifest carries `ContentProtection`, a PSSH box, `SAMPLE-AES`, or a non-identity `KEYFORMAT`. Terminal by design — there is no override. |
| `AES-128` with identity key    | Protected content — not supported                        | Deliberate over-refusal, see [architecture.md](architecture.md). Terminal.                                                                    |
| No `EXT-X-ENDLIST`             | Live stream, unsupported in v1                           | Live capture is a v1 non-goal ([FUTURE.md](../FUTURE.md)).                                                                                    |
| `type="dynamic"` MPD           | Live stream, unsupported in v1                           | As above.                                                                                                                                     |
| Multi-period MPD               | Warning: only the first period will download             | v1 reads Period 0. The download will be shorter than the presentation.                                                                        |
| Manifest fetch returns 401/403 | Names the failing video/audio playlist, status, and host | The page-context request and background replay were both refused. Refresh expired media URLs, then retry.                                     |
| Manifest does not parse        | The specific parser error                                | Usually not HLS/DASH at all. A genuine parser bug is worth an issue with the manifest attached.                                               |

## Downloading (`packages/engine`)

| Code                | Retried | Meaning                                                                                                                                         |
| ------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_REFUSED`      | No      | 401/403. The replayed request context was not enough, and will not be on the fourth attempt.                                                    |
| `SEGMENT_MISSING`   | No      | 404/410. The manifest references a segment the server does not have.                                                                            |
| `RANGE_MISMATCH`    | No      | A ranged request came back the wrong length — the server ignored `Range` and sent the whole file. Writing it would corrupt the output silently. |
| `STORAGE_FAILED`    | No      | The segment store rejected a write, almost always the browser's storage quota.                                                                  |
| `RETRIES_EXHAUSTED` | Yes     | Transient failures (timeouts, 5xx, 429) that did not clear in four attempts.                                                                    |
| `CANCELLED`         | —       | The user cancelled. Staged segments are discarded.                                                                                              |

Retryable failures use exponential backoff with full jitter from a 500 ms base.
Fatal ones stop the whole job immediately rather than working through the
remaining segments against a server that is refusing every one.

## Delivery and the companion app

| Condition                      | Shown as                                              | Remedy                                                                                                       |
| ------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Host not registered            | The companion app is not registered, with the command | `sluice-host install --chrome-id <id>`                                                                       |
| Host registered, ffmpeg absent | Installed, but ffmpeg is missing, with its reason     | Install ffmpeg, or set `SLUICE_FFMPEG`. `sluice-host probe` reports what it found.                           |
| Host rejects this extension    | The companion app refused this extension              | Re-run `install` with the right `--chrome-id`.                                                               |
| MPEG-TS, no host               | Needs the companion app, with why                     | Segments stay on disk; install the host and press **Retry**.                                                 |
| Separate A/V, no host          | Needs the companion app, with why                     | As above.                                                                                                    |
| `PATH_REJECTED`                | The output location is not allowed                    | The host only writes inside its allow-list. `sluice-host probe` prints it; `SLUICE_OUTPUT_ROOTS` changes it. |
| `FFMPEG_EXIT`                  | ffmpeg exited with status N, plus its stderr          | Staged inputs are kept for diagnosis. **Retry** re-runs only the mux.                                        |

### Why delivery failing is not the download failing

A job whose segments are all downloaded but whose mux failed stays resumable: the
queue offers **Retry**, which re-runs delivery alone. Re-running a mux is
seconds; re-running a download is hundreds of megabytes. Staged segments are only
discarded once there is a file to show for them.

## Request-context failures

Browser-managed headers such as `Referer`, `Origin`, `User-Agent`, client hints,
and `Sec-Fetch-*` cannot be assigned by ordinary `fetch`. Sluice replays them
with a short-lived `declarativeNetRequest` session rule scoped to the exact
manifest or segment URL. Cookies come from the browser cookie jar, while custom
auth headers such as `Authorization` and `X-*-Token` are replayed from the
captured player request.

An absent header is preserved as absent. In particular, Sluice does not invent
an `Origin` from the page URL: ordinary GET requests frequently omit it, and a
strict CDN may reject a synthetic value. Child HLS playlists are first fetched
inside the original player frame so its normal referrer, cookie partition, and
network identity remain intact; the background replay is the fallback.

For embedded players, Sluice also resolves Chromium's top-level cookie partition
and reads its cookie values only while starting the request; those values are
never persisted. The rule is removed after the request and never applies to page
traffic. If a site still rejects a manifest, the popup reports the actual HTTP
status and host, which distinguishes expired URLs and server-side restrictions
from a missing request header.
