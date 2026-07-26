/**
 * Message contract between the content script, the popup and the background
 * worker. One discriminated union in one file, so a new message type cannot be
 * added on one side without the other side failing to typecheck.
 */
import type { ResolvedItem } from './resolve';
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
  /** Popup asking for a detected item's manifest to be fetched and parsed. */
  | { type: 'resolve-media'; tabId: number; id: string }
  /** Content script reporting a DOM scan result. */
  | { type: 'dom-media'; pageUrl: string; title: string | null; sightings: DomMediaSighting[] };

export type Response =
  | { type: 'media-list'; items: DetectedMedia[] }
  | { type: 'media-resolved'; item: ResolvedItem }
  | { type: 'ack' }
  | { type: 'error'; message: string };
