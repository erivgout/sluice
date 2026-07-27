// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { findCapturedManifest, manifestCacheKey } from './manifest-cache';

describe('findCapturedManifest', () => {
  it('prefers an exact URL match', () => {
    const manifests = new Map([
      [manifestCacheKey(7, 'https://cdn.test/video.m3u8?token=old'), 'old'],
      [manifestCacheKey(7, 'https://cdn.test/video.m3u8?token=new'), 'new'],
    ]);

    expect(findCapturedManifest(manifests, 7, 'https://cdn.test/video.m3u8?token=old')).toBe('old');
  });

  it('reuses the newest same-path response when signed query values rotate', () => {
    const manifests = new Map([
      [manifestCacheKey(7, 'https://cdn.test/video.m3u8?token=old'), 'old'],
      [manifestCacheKey(7, 'https://cdn.test/video.m3u8?token=current'), 'current'],
    ]);

    expect(
      findCapturedManifest(
        manifests,
        7,
        'https://cdn.test/video.m3u8?token=next&sessionId=rotated',
      ),
    ).toBe('current');
  });

  it('does not answer one rendition with another selected by query parameter', () => {
    const manifests = new Map([
      [manifestCacheKey(7, 'https://cdn.test/index.m3u8?quality=480&token=played'), '480p'],
    ]);

    expect(
      findCapturedManifest(manifests, 7, 'https://cdn.test/index.m3u8?quality=1080&token=next'),
    ).toBeUndefined();
    expect(
      findCapturedManifest(manifests, 7, 'https://cdn.test/index.m3u8?quality=480&token=next'),
    ).toBe('480p');
  });

  it('does not cross tab, origin, or rendition path boundaries', () => {
    const manifests = new Map([
      [manifestCacheKey(8, 'https://cdn.test/video.m3u8?token=same-path'), 'other-tab'],
      [manifestCacheKey(7, 'https://other.test/video.m3u8?token=same-path'), 'other-origin'],
      [manifestCacheKey(7, 'https://cdn.test/1080p.m3u8?token=same-origin'), 'other-path'],
    ]);

    expect(
      findCapturedManifest(manifests, 7, 'https://cdn.test/video.m3u8?token=next'),
    ).toBeUndefined();
  });
});
