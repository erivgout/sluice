/**
 * Minimal declarations for the cross-check oracles.
 *
 * Neither package ships TypeScript types. Rather than casting to `any` at every
 * use, the surface the cross-check actually reads is declared here — which also
 * documents exactly how much of each oracle we depend on.
 *
 * These are dev-only. Nothing in `src/` imports either package.
 */

declare module 'm3u8-parser' {
  type Resolution = { width: number; height: number };

  type M3u8Playlist = {
    uri?: string;
    attributes?: {
      BANDWIDTH?: number;
      'AVERAGE-BANDWIDTH'?: number;
      RESOLUTION?: Resolution;
      CODECS?: string;
      AUDIO?: string;
    };
  };

  type M3u8Segment = {
    uri?: string;
    duration?: number;
    byterange?: { length: number; offset: number };
    map?: { uri?: string };
  };

  type M3u8Manifest = {
    playlists?: M3u8Playlist[];
    segments?: M3u8Segment[];
    endList?: boolean;
    targetDuration?: number;
    mediaSequence?: number;
    mediaGroups?: Record<string, Record<string, Record<string, unknown>>>;
  };

  export class Parser {
    push(chunk: string): void;
    end(): void;
    readonly manifest: M3u8Manifest;
  }
}

declare module 'mpd-parser' {
  type Resolution = { width: number; height: number };

  type MpdSegment = {
    resolvedUri?: string;
    duration?: number;
    map?: { resolvedUri?: string };
  };

  type MpdPlaylist = {
    attributes?: {
      BANDWIDTH?: number;
      RESOLUTION?: Resolution;
      codecs?: string;
      NAME?: string;
    };
    segments?: MpdSegment[];
  };

  type MpdManifest = {
    playlists?: MpdPlaylist[];
    duration?: number;
    mediaGroups?: Record<string, Record<string, Record<string, { playlists?: MpdPlaylist[] }>>>;
  };

  export function parse(manifest: string, options?: { manifestUri?: string }): MpdManifest;
}
