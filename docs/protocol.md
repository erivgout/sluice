# Native messaging protocol

> Status: specified in milestone 0, implemented in milestone 4. Treat this
> document as the contract; `native-host/protocol` must match it exactly.

The extension and `openvdh-host` talk over the host process's stdin/stdout using
Chrome's native messaging framing.

## Framing

Every message, in both directions, is:

```
┌────────────────────────┬──────────────────────────────┐
│ 4 bytes, uint32 LE     │ N bytes, UTF-8 JSON          │
│ = N (payload length)   │                              │
└────────────────────────┴──────────────────────────────┘
```

Little-endian regardless of host architecture.

**Chrome caps a single message at 1 MB.** Media bytes never cross this channel.
The extension writes segments to disk and sends **file paths**; the host reads
them itself.

## Extension → host

### `hello`

Sent once immediately after the port opens.

<!-- prettier-ignore -->
```jsonc
{ "type": "hello", "version": "1.0.0" }
```

`version` is the _extension's_ version. The host may refuse a major mismatch.

### `probe`

Asks whether a usable ffmpeg exists. The extension uses the answer to decide
between the full pipeline and the degraded no-host mode.

<!-- prettier-ignore -->
```jsonc
{ "type": "probe" }
```

### `mux`

<!-- prettier-ignore -->
```jsonc
{
  "type": "mux",
  "jobId": "9f2c…",
  "inputs": [
    { "path": "/tmp/openvdh/9f2c/video.ts", "kind": "video" },
    { "path": "/tmp/openvdh/9f2c/audio.m4a", "kind": "audio" }
  ],
  "container": "mp4",
  "transcode": null,
  "outputPath": "/home/u/Downloads/title.mp4"
}
```

- `inputs[].kind` is `"video" | "audio" | "muxed"`.
- `container` is `"mp4" | "mkv"`.
- `transcode` is `null` for the default `-c copy` remux, or
  `{ "vcodec": "libx264", "crf": 23 }` to re-encode. Transcoding is opt-in and
  never inferred.

### `cancel`

<!-- prettier-ignore -->
```jsonc
{ "type": "cancel", "jobId": "9f2c…" }
```

Terminates the ffmpeg process for that job and removes any partial output.

## Host → extension

### `ready`

Response to `hello`, and to `probe`.

<!-- prettier-ignore -->
```jsonc
{
  "type": "ready",
  "hostVersion": "1.0.0",
  "ffmpeg": { "found": true, "version": "6.1.1", "path": "/usr/bin/ffmpeg" }
}
```

When `found` is `false`, `ffmpeg` carries a `reason` string that is shown to the
user verbatim. "Install the companion app" is not an acceptable error message
when the real problem is "ffmpeg is not on PATH".

### `progress`

<!-- prettier-ignore -->
```jsonc
{ "type": "progress", "jobId": "9f2c…", "percent": 42.5, "speed": "1.8x" }
```

Derived from `ffmpeg -progress pipe:1 -nostats` key/value output. Never from
scraping stderr — that format is not stable across ffmpeg versions.

### `done`

<!-- prettier-ignore -->
```jsonc
{ "type": "done", "jobId": "9f2c…", "outputPath": "…", "bytes": 184320000 }
```

### `error`

<!-- prettier-ignore -->
```jsonc
{
  "type": "error",
  "jobId": "9f2c…",
  "code": "FFMPEG_EXIT",
  "message": "ffmpeg exited with status 1",
  "detail": "…last 2 KB of stderr…"
}
```

`code` is a stable machine-readable enum; `message` is user-facing; `detail` is
diagnostic and may be long.

| code             | meaning                                                |
| ---------------- | ------------------------------------------------------ |
| `FFMPEG_MISSING` | No ffmpeg found at the configured path or on `PATH`.   |
| `FFMPEG_EXIT`    | ffmpeg ran and exited non-zero.                        |
| `BAD_REQUEST`    | Malformed message, unknown `type`, or missing field.   |
| `PATH_REJECTED`  | `outputPath` failed sanitization (see below).          |
| `INPUT_MISSING`  | A declared input path does not exist or is unreadable. |
| `CANCELLED`      | The job was cancelled by the extension.                |

## Host security requirements

These are not optional; they are the reason the host is small.

1. **Never pass user strings to a shell.** Use `exec.Command` with an argv slice.
   No `sh -c`, no string interpolation into a command line.
2. **Sanitize `outputPath`.** Reject any path containing `..`, reject
   non-absolute paths, resolve symlinks, and require the result to sit inside a
   configured allow-list of directories (default: the OS Downloads directory).
   A message from a compromised or spoofed extension must not be able to write to
   arbitrary locations.
3. **Concatenate via a demuxer list file**, not a `concat:a|b|c` string. A long
   video blows past argv length limits.
4. **Clean up staged segments on success; leave them on failure** so a failed job
   can be diagnosed.

## Registration

The browser only launches the host if a JSON manifest is installed at an
OS-specific location:

| OS              | Path                                                                                                           |
| --------------- | -------------------------------------------------------------------------------------------------------------- |
| Linux (Chrome)  | `~/.config/google-chrome/NativeMessagingHosts/dev.openvdh.host.json`                                           |
| Linux (Firefox) | `~/.mozilla/native-messaging-hosts/dev.openvdh.host.json`                                                      |
| macOS (Chrome)  | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.openvdh.host.json`                       |
| macOS (Firefox) | `~/Library/Application Support/Mozilla/NativeMessagingHosts/dev.openvdh.host.json`                             |
| Windows         | Registry value `HKCU\Software\Google\Chrome\NativeMessagingHosts\dev.openvdh.host` pointing at a manifest file |

`openvdh-host install` writes these; `openvdh-host uninstall` removes them. This
is the single biggest support burden for projects of this kind, so it is a
first-class command with specific error messages — not a shell snippet in a
README.
