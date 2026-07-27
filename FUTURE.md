# Future work

Explicit non-goals for v1, recorded here so they stay out of the milestones.
Nothing in this file should be built before M6 ships.

## Deferred features

- **Live stream capture.** A media playlist without `EXT-X-ENDLIST` is a live
  stream. v1 detects it and marks it unsupported. Supporting it means a rolling
  playlist poller, a growing segment list, and an explicit stop control — a
  different download model, not an extension of the current one.
- **Subtitle and caption extraction.** HLS `EXT-X-MEDIA` with `TYPE=SUBTITLES`,
  DASH text AdaptationSets, WebVTT segment assembly. The parsers already have to
  see these tags; v1 just ignores them.
- **Playlist-of-videos batch mode.** Detecting several items on a page and
  queueing them as one unit.
- **Chapters and metadata embedding.** Title, artist, chapter markers passed
  through to ffmpeg's metadata options.

## Known gaps in what does ship

- **`Referer` and `Origin` are not replayed on segment fetches.** Both are
  forbidden header names, so `fetch` drops them silently, and a CDN that gates on
  `Referer` will refuse us. Fixing it needs a `declarativeNetRequest` rule scoped
  to the in-flight request. The values are already captured at detection time, so
  nothing has to be re-detected. Cookies and custom auth headers do work today.
- **`SegmentBase` downloads the whole file.** Enumerating sub-segments means
  fetching and parsing the `sidx` box. Downloading the file whole is correct,
  just less granular — no resume within a Representation.
- **Assembly holds a track in one Blob.** The parts stay disk-backed as OPFS
  `File` handles, so this is not a memory copy, but it does mean a track is
  staged to the Downloads folder before it is muxed. A very large download
  briefly needs roughly twice its own size on disk.

## Ideas without a home yet

- **Byte-accurate progress.** Currently progress is completed-segments over
  total-segments, because segment sizes are not known up front for HLS. A
  `HEAD`-based size probe would give real byte progress at the cost of an extra
  round trip per segment — probably not worth it.
- **Multi-period DASH.** v1 takes Period 0 and warns rather than silently
  truncating. Full support means concatenating periods with possibly different
  codecs, which is a transcode decision, not a remux one.
- **Configurable ffmpeg presets** beyond the single optional transcode block in
  the mux message.
- **A CLI that reuses `packages/manifests` and `packages/engine`** directly,
  skipping the browser entirely. The package boundaries were drawn to make this
  possible; whether it's worth building is another question.
