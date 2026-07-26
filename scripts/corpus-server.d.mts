/**
 * Types for `corpus-server.mjs`.
 *
 * The server is plain JS because it is also a runnable script, but tests import
 * it, so it needs a declaration to satisfy `strict` typechecking.
 */

export declare const CORPUS_DIR: string;

export type CorpusServer = {
  port: number;
  /** e.g. `http://127.0.0.1:54321` */
  baseUrl: string;
  /** Absolute URL for a corpus-relative path, e.g. `hls-single/index.m3u8`. */
  url(path: string): string;
  /** Destroys open sockets and closes the listener. */
  close(): Promise<void>;
};

export declare function startCorpusServer(options?: {
  root?: string;
  /** Defaults to 0 — an ephemeral port, so parallel test files don't collide. */
  port?: number;
}): Promise<CorpusServer>;
