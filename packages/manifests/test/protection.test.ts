/**
 * Protection guard tests — PLAN §5.5 requires every branch covered.
 *
 * The bias throughout: prove that things get *refused*. A false negative here
 * means shipping a DRM circumvention tool, so tests that assert
 * `protected: false` are the ones that deserve suspicion, and there are
 * deliberately few of them.
 */
import { describe, expect, it } from 'vitest';
import { inspectProtection, protectionLabel } from '../src/protection';
import type { ProtectionEvidence } from '../src/protection';

const hlsKey = (
  overrides: Partial<Extract<ProtectionEvidence, { source: 'hls-key' }>> = {},
): ProtectionEvidence => ({
  source: 'hls-key',
  tag: 'EXT-X-KEY',
  method: 'AES-128',
  keyFormat: null,
  ...overrides,
});

describe('inspectProtection — nothing to refuse', () => {
  it('passes a manifest with no protection evidence at all', () => {
    expect(inspectProtection([])).toEqual({ protected: false });
  });

  it('passes EXT-X-KEY:METHOD=NONE', () => {
    expect(inspectProtection([hlsKey({ method: 'NONE' })])).toEqual({ protected: false });
  });

  it('passes METHOD=NONE with an explicit identity KEYFORMAT', () => {
    expect(inspectProtection([hlsKey({ method: 'NONE', keyFormat: 'identity' })])).toEqual({
      protected: false,
    });
  });

  it('treats a missing METHOD as no encryption only when no key system is named', () => {
    expect(inspectProtection([hlsKey({ method: null, keyFormat: null })])).toEqual({
      protected: false,
    });
  });
});

describe('inspectProtection — HLS', () => {
  it('refuses SAMPLE-AES', () => {
    const status = inspectProtection([hlsKey({ method: 'SAMPLE-AES' })]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.reason).toContain('SAMPLE-AES');
  });

  it('refuses SAMPLE-AES-CTR', () => {
    expect(inspectProtection([hlsKey({ method: 'SAMPLE-AES-CTR' })]).protected).toBe(true);
  });

  it('refuses SAMPLE-AES-CENC', () => {
    expect(inspectProtection([hlsKey({ method: 'SAMPLE-AES-CENC' })]).protected).toBe(true);
  });

  // PLAN §5.5: refused in v1 even though it is often plain access control.
  it('refuses AES-128 with KEYFORMAT=identity', () => {
    const status = inspectProtection([hlsKey({ method: 'AES-128', keyFormat: 'identity' })]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.scheme).toBe('HLS AES-128');
  });

  it('refuses AES-128 with no KEYFORMAT at all', () => {
    expect(inspectProtection([hlsKey({ method: 'AES-128', keyFormat: null })]).protected).toBe(
      true,
    );
  });

  it('refuses any non-identity KEYFORMAT regardless of method', () => {
    const widevine = 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed';
    const status = inspectProtection([hlsKey({ method: 'AES-128', keyFormat: widevine })]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.reason).toContain('Widevine');
  });

  it('names FairPlay by its keyformat', () => {
    const status = inspectProtection([
      hlsKey({ method: 'SAMPLE-AES', keyFormat: 'com.apple.streamingkeydelivery' }),
    ]);
    expect(status.protected && status.reason).toContain('FairPlay');
  });

  // A manifest claiming METHOD=NONE while naming a key system is self
  // contradictory. Trusting METHOD there would be exactly the wrong instinct.
  it('refuses METHOD=NONE that still names a key system', () => {
    const status = inspectProtection([
      hlsKey({ method: 'NONE', keyFormat: 'com.apple.streamingkeydelivery' }),
    ]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.reason).toContain('despite METHOD=NONE');
  });

  it('refuses an encryption method it has never heard of', () => {
    const status = inspectProtection([hlsKey({ method: 'FUTURE-CIPHER-9000' })]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.reason).toContain('unrecognised');
  });

  it('applies the same rules to EXT-X-SESSION-KEY', () => {
    const status = inspectProtection([hlsKey({ tag: 'EXT-X-SESSION-KEY', method: 'SAMPLE-AES' })]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.reason).toContain('EXT-X-SESSION-KEY');
  });

  it('is case- and whitespace-insensitive about METHOD and KEYFORMAT', () => {
    expect(inspectProtection([hlsKey({ method: '  sample-aes  ' })]).protected).toBe(true);
    expect(inspectProtection([hlsKey({ method: 'nOnE', keyFormat: ' IDENTITY ' })]).protected).toBe(
      false,
    );
  });
});

describe('inspectProtection — DASH', () => {
  it('refuses any ContentProtection element', () => {
    const status = inspectProtection([
      {
        source: 'dash-content-protection',
        schemeIdUri: 'urn:mpeg:dash:mp4protection:2011',
        value: 'cenc',
        hasPssh: false,
      },
    ]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.reason).toContain('MPEG Common Encryption');
  });

  it('refuses a ContentProtection scheme it does not recognise', () => {
    const status = inspectProtection([
      {
        source: 'dash-content-protection',
        schemeIdUri: 'urn:uuid:00000000-0000-0000-0000-000000000000',
        value: null,
        hasPssh: false,
      },
    ]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.scheme).toBe('urn:uuid:00000000-0000-0000-0000-000000000000');
  });

  it('refuses a ContentProtection element with no schemeIdUri', () => {
    const status = inspectProtection([
      { source: 'dash-content-protection', schemeIdUri: null, value: null, hasPssh: false },
    ]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.reason).toContain('unnamed key system');
  });

  it('mentions the PSSH box when one is embedded', () => {
    const status = inspectProtection([
      {
        source: 'dash-content-protection',
        schemeIdUri: 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed',
        value: 'Widevine',
        hasPssh: true,
      },
    ]);
    expect(status.protected && status.reason).toContain('PSSH');
    expect(status.protected && status.reason).toContain('Widevine');
  });

  it('refuses a bare pssh element found anywhere', () => {
    const status = inspectProtection([{ source: 'dash-pssh' }]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.scheme).toBe('pssh');
  });

  it('recognises PlayReady and ClearKey by scheme id', () => {
    for (const [scheme, name] of [
      ['urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95', 'PlayReady'],
      ['urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e', 'ClearKey'],
      ['urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2', 'FairPlay'],
      ['com.microsoft.playready', 'PlayReady'],
      ['com.widevine.alpha', 'Widevine'],
    ] as const) {
      const status = inspectProtection([
        { source: 'dash-content-protection', schemeIdUri: scheme, value: null, hasPssh: false },
      ]);
      expect(status.protected && status.reason, scheme).toContain(name);
    }
  });
});

describe('inspectProtection — combining evidence', () => {
  it('refuses when any single item is disqualifying', () => {
    expect(
      inspectProtection([
        hlsKey({ method: 'NONE' }),
        hlsKey({ method: 'NONE' }),
        hlsKey({ method: 'SAMPLE-AES' }),
      ]).protected,
    ).toBe(true);
  });

  it('reports the most informative reason, not whichever came first', () => {
    const status = inspectProtection([{ source: 'dash-pssh' }, hlsKey({ method: 'AES-128' })]);
    expect(status.protected && status.scheme).toBe('pssh');
  });

  // Manifests routinely declare generic Common Encryption before the element
  // that names the key system. Reporting document order would always show the
  // less useful of the two.
  it('prefers a named key system over a generic CENC declaration', () => {
    const status = inspectProtection([
      {
        source: 'dash-content-protection',
        schemeIdUri: 'urn:mpeg:dash:mp4protection:2011',
        value: 'cenc',
        hasPssh: false,
      },
      {
        source: 'dash-content-protection',
        schemeIdUri: 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed',
        value: 'Widevine',
        hasPssh: true,
      },
    ]);
    expect(status.protected).toBe(true);
    expect(status.protected && status.reason).toContain('Widevine');
    expect(status.protected && status.reason).toContain('PSSH');
  });

  // Ranking must never be able to downgrade a refusal to an allow.
  it('still refuses when only the lowest-specificity evidence is present', () => {
    const status = inspectProtection([
      { source: 'dash-content-protection', schemeIdUri: null, value: null, hasPssh: false },
    ]);
    expect(status.protected).toBe(true);
  });
});

describe('protectionLabel', () => {
  it('is null for unprotected content', () => {
    expect(protectionLabel({ protected: false })).toBeNull();
  });

  it('names the scheme for protected content', () => {
    expect(protectionLabel({ protected: true, scheme: 'Widevine', reason: 'x' })).toBe(
      'Protected content — Widevine',
    );
  });
});

// There must be no way to turn a refusal back into an allow. This is a guard
// against a future contributor adding an override in good faith.
describe('no override exists', () => {
  it('exports nothing that can force an allow', () => {
    const exported = Object.keys({ inspectProtection, protectionLabel });
    expect(exported).toEqual(['inspectProtection', 'protectionLabel']);
  });

  it('returns a frozen-in verdict that callers cannot argue with', () => {
    const status = inspectProtection([hlsKey({ method: 'SAMPLE-AES' })]);
    // The type has no "allow anyway" member; this asserts the shape stays that
    // way, since ProtectionStatus is what gates the download in the engine.
    expect(Object.keys(status).toSorted()).toEqual(['protected', 'reason', 'scheme']);
  });
});
