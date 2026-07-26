/**
 * Message contract between the content script, the popup and the background
 * worker. One discriminated union in one file, so a new message type cannot be
 * added on one side without the other side failing to typecheck.
 */
import type { DetectedMedia } from './types';

/** Media the content script found in the DOM (PLAN §2.1: secondary detector). */
export type DomMediaSighting = {
  url: string;
  /** The `<video>` / `<audio>` / `<source>` tag it came from. */
  tagName: string;
  contentType: string | null;
};

export type Request =
  /** Popup asking for what has been detected in a tab. */
  | { type: 'list-media'; tabId: number }
  /** Content script reporting a DOM scan result. */
  | { type: 'dom-media'; pageUrl: string; title: string | null; sightings: DomMediaSighting[] };

export type Response =
  | { type: 'media-list'; items: DetectedMedia[] }
  | { type: 'ack' }
  | { type: 'error'; message: string };

export type ResponseFor<R extends Request> = R extends { type: 'list-media' }
  ? Extract<Response, { type: 'media-list' | 'error' }>
  : Extract<Response, { type: 'ack' | 'error' }>;
