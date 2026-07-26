import { describe, expect, it } from 'vitest';
import type { MediaItem, ProtectionStatus } from '../src/index';

/**
 * M0 smoke test. Its real job is to prove the toolchain wiring (workspace
 * resolution, strict TS, vitest) end to end before M2 lands the parsers.
 */
describe('core model', () => {
  it('narrows ProtectionStatus on the discriminant', () => {
    const status: ProtectionStatus = {
      protected: true,
      scheme: 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed',
      reason: 'DASH ContentProtection element present',
    };

    expect(status.protected ? status.scheme : null).toContain('urn:uuid:');
  });

  it('models a progressive item without segments resolved', () => {
    const item: MediaItem = {
      id: 'abc123',
      kind: 'progressive',
      pageUrl: 'https://example.invalid/watch',
      manifestUrl: 'https://cdn.example.invalid/clip.mp4',
      title: 'Clip',
      variants: [
        {
          id: 'v0',
          url: 'https://cdn.example.invalid/clip.mp4',
          contentType: 'muxed',
          codec: 'avc1.640028',
          width: 1920,
          height: 1080,
          bandwidth: null,
          durationSec: 60,
          estimatedBytes: 12_582_912,
          segments: 'lazy',
          initSegment: null,
        },
      ],
      protection: { protected: false },
      requestContext: {
        referer: 'https://example.invalid/watch',
        origin: 'https://example.invalid',
        userAgent: null,
        extraHeaders: {},
        cookieStoreId: null,
      },
    };

    expect(item.variants[0]?.segments).toBe('lazy');
  });
});
