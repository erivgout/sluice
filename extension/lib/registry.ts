// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Per-tab media registry — PLAN §5.2.
 *
 * Pure data structure: no `browser.*` calls. The background worker owns
 * persistence and lifecycle events and drives this. Keeping it side-effect free
 * is what makes the dedup and eviction rules testable.
 */
import { mediaIdentityUrl, normalizeContentType } from './detect';
import type { DetectedMedia, RegistrySnapshot } from './types';

/**
 * A page that streams for a long time can issue a lot of distinct manifest URLs
 * (ad breaks, DRM probes, quality switches). Cap what we keep per tab so a
 * pathological page cannot grow the registry without bound.
 */
export const MAX_ITEMS_PER_TAB = 200;

export class MediaRegistry {
  /** tabId -> normalized url -> entry. Insertion order is detection order. */
  readonly #byTab = new Map<number, Map<string, DetectedMedia>>();

  /**
   * Adds an entry unless the tab already has one for the same URL. Returns the
   * stored entry and whether it was newly added, so the caller knows when the
   * badge needs updating.
   */
  add(tabId: number, item: DetectedMedia): { added: boolean; item: DetectedMedia } {
    const key = mediaIdentityUrl(item.url);
    let tab = this.#byTab.get(tabId);
    if (!tab) {
      tab = new Map();
      this.#byTab.set(tabId, tab);
    }

    const existing = tab.get(key);
    if (existing) {
      // A repeat sighting can still carry better information — a DOM scan that
      // finds a title for something the network detector saw first, say. Fill in
      // blanks, but never downgrade a populated field to null.
      const merged: DetectedMedia = {
        ...existing,
        // Keep the newest fetchable URL and its request context while retaining
        // human-facing metadata learned from earlier sightings.
        url: item.url,
        requestContext: item.requestContext,
        detectedAt: item.detectedAt,
        title: existing.title ?? item.title,
        thumbnailUrl: existing.thumbnailUrl ?? item.thumbnailUrl,
        contentType: existing.contentType ?? item.contentType,
        contentLength: existing.contentLength ?? item.contentLength,
      };
      tab.set(key, merged);
      return { added: false, item: merged };
    }

    tab.set(key, item);

    // Evict oldest first; the newest sighting is the one the user is looking at.
    while (tab.size > MAX_ITEMS_PER_TAB) {
      const oldest = tab.keys().next();
      if (oldest.done) break;
      tab.delete(oldest.value);
    }

    return { added: true, item };
  }

  /** Detection-ordered entries for a tab. */
  list(tabId: number): DetectedMedia[] {
    const tab = this.#byTab.get(tabId);
    return tab ? [...tab.values()] : [];
  }

  count(tabId: number): number {
    return this.#byTab.get(tabId)?.size ?? 0;
  }

  /**
   * Adds human-facing page metadata to every technical network detection.
   * Top-frame titles may replace an iframe/player title; thumbnails only fill
   * blanks because a video poster is usually more useful than a site logo.
   */
  enrichTab(
    tabId: number,
    metadata: { title: string | null; thumbnailUrl: string | null },
    options: { preferTitle?: boolean } = {},
  ): boolean {
    const tab = this.#byTab.get(tabId);
    if (!tab) return false;

    let changed = false;
    for (const [key, item] of tab) {
      const title =
        options.preferTitle && metadata.title !== null
          ? metadata.title
          : (item.title ?? metadata.title);
      const thumbnailUrl = item.thumbnailUrl ?? metadata.thumbnailUrl;
      if (title === item.title && thumbnailUrl === item.thumbnailUrl) continue;
      tab.set(key, { ...item, title, thumbnailUrl });
      changed = true;
    }
    return changed;
  }

  /**
   * Manifest URLs known for a tab, for the sibling-of-known-manifest segment
   * filter. Progressive entries are excluded: they are not manifests, and
   * treating one as a directory root would suppress every other file beside it.
   */
  manifestUrls(tabId: number): string[] {
    return this.list(tabId)
      .filter((item) => item.kind === 'hls' || item.kind === 'dash')
      .map((item) => item.url);
  }

  clearTab(tabId: number): void {
    this.#byTab.delete(tabId);
  }

  /** Removes entries related to a resolved parent manifest. */
  removeWhere(tabId: number, predicate: (item: DetectedMedia) => boolean): DetectedMedia[] {
    const tab = this.#byTab.get(tabId);
    if (!tab) return [];

    const removed: DetectedMedia[] = [];
    for (const [key, item] of tab) {
      if (!predicate(item)) continue;
      tab.delete(key);
      removed.push(item);
    }
    if (tab.size === 0) this.#byTab.delete(tabId);
    return removed;
  }

  /** Tabs that currently hold at least one entry. */
  tabs(): number[] {
    return [...this.#byTab.keys()];
  }

  /** Drops tabs that no longer exist, e.g. after the worker restarts. */
  retainTabs(liveTabIds: Iterable<number>): void {
    const live = new Set(liveTabIds);
    for (const tabId of this.#byTab.keys()) {
      if (!live.has(tabId)) this.#byTab.delete(tabId);
    }
  }

  toSnapshot(): RegistrySnapshot {
    const snapshot: RegistrySnapshot = {};
    for (const [tabId, tab] of this.#byTab) {
      snapshot[String(tabId)] = [...tab.values()];
    }
    return snapshot;
  }

  static fromSnapshot(snapshot: RegistrySnapshot | undefined | null): MediaRegistry {
    const registry = new MediaRegistry();
    if (!snapshot) return registry;

    for (const [tabId, items] of Object.entries(snapshot)) {
      const numericTabId = Number(tabId);
      if (!Number.isInteger(numericTabId)) continue;
      for (const item of items) {
        const staleHtmlManifest =
          item.kind !== 'progressive' && normalizeContentType(item.contentType) === 'text/html';
        if (!staleHtmlManifest) registry.add(numericTabId, item);
      }
    }
    return registry;
  }
}
