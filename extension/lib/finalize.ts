// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Turning staged segments into a file the user can play — PLAN §5.8.
 *
 * There is an awkward fact in the middle of this: the native host cannot read
 * OPFS. OPFS lives inside the browser profile in an opaque form, so "send the
 * host a file path" (docs/protocol.md) needs a real path first. The route is:
 * concatenate each track in the offscreen document, hand the blob to
 * `chrome.downloads` to land it in a staging folder, ask `downloads.search` for
 * the absolute path it actually used, then give *those* paths to the host.
 *
 * The strategy decision is kept pure and separate from all of that, because it
 * is the part with real branching and it is the part worth testing.
 */

/** What a track's segments actually are, which decides whether a mux is needed. */
export type TrackFormat = 'mpegts' | 'fmp4' | 'progressive' | 'unknown';

export type TrackShape = {
  trackId: string;
  contentType: 'video' | 'audio' | 'muxed';
  format: TrackFormat;
  /** True when the track has an EXT-X-MAP / <Initialization> segment. */
  hasInit: boolean;
};

export type Strategy =
  /** Hand the tracks to the native host to remux into one container. */
  | { kind: 'mux'; container: 'mp4'; reason: string }
  /**
   * Concatenate in the browser and save directly. Only correct when the result
   * is already a playable file, which means one track whose segments need no
   * container change.
   */
  | { kind: 'concat'; extension: string; reason: string }
  /** Nothing honest can be produced here without the companion app. */
  | { kind: 'needs-host'; reason: string };

/** Guesses a track's format from its segment URLs. */
export function formatOf(segmentUrls: readonly string[], hasInit: boolean): TrackFormat {
  const first = segmentUrls.find((url) => url.length > 0);
  if (first === undefined) return 'unknown';

  let path = first;
  try {
    path = new URL(first).pathname;
  } catch {
    // Keep the raw string; the extension check below still works on it.
  }
  const extension = path.slice(path.lastIndexOf('.')).toLowerCase();

  switch (extension) {
    case '.ts':
    case '.m2ts':
      return 'mpegts';
    case '.m4s':
    case '.cmfv':
    case '.cmfa':
      return 'fmp4';
    case '.mp4':
    case '.m4a':
    case '.m4v':
      // An init segment means this is fragmented, which concatenates cleanly.
      return hasInit ? 'fmp4' : 'progressive';
    case '.webm':
    case '.mp3':
    case '.aac':
      return 'progressive';
    default:
      return 'unknown';
  }
}

/**
 * Decides how to finish a job.
 *
 * The rule that matters: never silently produce a broken file (PLAN §5.8). If a
 * concatenation would not be playable, this returns `needs-host` with a reason
 * rather than saving something that looks like a download and is not.
 */
export function chooseStrategy(tracks: readonly TrackShape[], hostAvailable: boolean): Strategy {
  if (tracks.length === 0) {
    return { kind: 'needs-host', reason: 'This download produced no tracks.' };
  }

  if (tracks.length > 1) {
    return hostAvailable
      ? {
          kind: 'mux',
          container: 'mp4',
          reason: 'Audio and video are separate streams and have to be combined.',
        }
      : {
          kind: 'needs-host',
          reason:
            'This source delivers audio and video as separate streams. Combining them into one playable file needs the companion app.',
        };
  }

  const track = tracks[0]!;

  // A single already-playable track can be concatenated in the browser. This is
  // the degraded mode that keeps the extension useful with no host installed.
  if (track.format === 'progressive') {
    return {
      kind: 'concat',
      extension: track.contentType === 'audio' ? 'm4a' : 'mp4',
      reason: 'A single complete file needs no processing.',
    };
  }

  if (track.format === 'fmp4') {
    // Fragmented MP4 segments, with their init segment, concatenate into a
    // valid MP4 byte-for-byte — but only a playable one. The fragments carry no
    // index and the init segment's duration is zero, so the result plays from
    // the start and cannot be seeked or scrubbed, and shows no length. ffmpeg
    // writes a real moov, so remux whenever there is a host to do it with.
    return hostAvailable
      ? {
          kind: 'mux',
          container: 'mp4',
          reason: 'Fragmented MP4 needs an index before it can be seeked.',
        }
      : {
          kind: 'concat',
          extension: track.contentType === 'audio' ? 'm4a' : 'mp4',
          reason:
            'Fragmented MP4 segments join into a playable file without remuxing, but it cannot be seeked until the companion app indexes it.',
        };
  }

  if (track.format === 'mpegts') {
    // Concatenated MPEG-TS plays in VLC and almost nothing else, and is not an
    // MP4 however it is named. Saving it as .mp4 would be the exact "silently
    // produce a broken file" the plan rules out.
    return hostAvailable
      ? { kind: 'mux', container: 'mp4', reason: 'MPEG-TS segments have to be remuxed into MP4.' }
      : {
          kind: 'needs-host',
          reason:
            'This stream uses MPEG-TS segments. Converting them to a playable MP4 needs the companion app.',
        };
  }

  return hostAvailable
    ? {
        kind: 'mux',
        container: 'mp4',
        reason: 'Unrecognised segment format; letting ffmpeg decide.',
      }
    : {
        kind: 'needs-host',
        reason: 'The segment format was not recognised, so it cannot be assembled without ffmpeg.',
      };
}

/** MIME type for a blob being handed to `chrome.downloads`. */
export function mimeTypeFor(format: TrackFormat, contentType: string): string {
  if (format === 'mpegts') return 'video/mp2t';
  if (contentType === 'audio') return 'audio/mp4';
  return 'video/mp4';
}

/** File extension to stage a track under, before any remux. */
export function stagingExtension(format: TrackFormat, contentType: string): string {
  if (format === 'mpegts') return 'ts';
  return contentType === 'audio' ? 'm4a' : 'mp4';
}

/** Where staged track files live, relative to the Downloads directory. */
export const STAGING_DIR = 'sluice-staging';

/**
 * Relative path for a staged track. Deliberately built from the job id and
 * track id rather than the title: it is an internal filename, and a title can
 * contain anything.
 */
export function stagingPath(jobId: string, trackId: string, extension: string): string {
  const safe = `${jobId}-${trackId}`.replaceAll(/[^a-zA-Z0-9._-]/g, '_');
  return `${STAGING_DIR}/${safe}.${extension}`;
}
