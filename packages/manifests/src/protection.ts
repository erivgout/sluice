// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The content-protection guard — PLAN §5.5. Security-critical.
 *
 * This module decides what sluice refuses. It runs during parsing, not in the
 * UI, so there is no code path that reaches a download having skipped it.
 *
 * Two rules govern changes here:
 *
 *   1. **Fail closed.** Anything that looks like content protection is refused.
 *      An unrecognised `ContentProtection` scheme, a key method we have never
 *      heard of, a malformed attribute — all refused. Being wrong in the
 *      permissive direction is the only failure mode that actually matters.
 *   2. **No override.** There is deliberately no "download anyway" flag, here or
 *      anywhere downstream. `ProtectionStatus` is terminal. Adding an escape
 *      hatch is not a welcome contribution.
 *
 * Note the deliberate over-refusal: `METHOD=AES-128` with `KEYFORMAT=identity`
 * is frequently plain access control rather than DRM, and other open-source
 * tools handle it. The line is jurisdiction-dependent, so this project refuses
 * it. See docs/architecture.md.
 */
import type { ProtectionStatus } from './types';

/**
 * Evidence gathered by a parser. The parsers' only job is to report what the
 * manifest said; every judgement lives in `inspectProtection`.
 */
export type ProtectionEvidence =
  | {
      source: 'hls-key';
      tag: 'EXT-X-KEY' | 'EXT-X-SESSION-KEY';
      /** `METHOD` verbatim, or `null` when the attribute was absent. */
      method: string | null;
      /** `KEYFORMAT` verbatim, or `null` when the attribute was absent. */
      keyFormat: string | null;
    }
  | {
      source: 'dash-content-protection';
      schemeIdUri: string | null;
      value: string | null;
      /** True when the element carried a `cenc:pssh` (or `pssh`) child. */
      hasPssh: boolean;
    }
  | {
      /** A `pssh` element found anywhere, even outside a ContentProtection. */
      source: 'dash-pssh';
    };

/**
 * Well-known key systems, for messages a user can act on. Recognising one is
 * *not* what triggers refusal — an unknown scheme is refused just the same.
 */
const KNOWN_SCHEMES: ReadonlyArray<{ match: RegExp; name: string }> = [
  { match: /^urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed$/i, name: 'Widevine' },
  { match: /^urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95$/i, name: 'PlayReady' },
  { match: /^urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2$/i, name: 'FairPlay' },
  { match: /^urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e$/i, name: 'ClearKey' },
  { match: /^urn:mpeg:dash:mp4protection:2011$/i, name: 'MPEG Common Encryption' },
  { match: /^com\.apple\.streamingkeydelivery$/i, name: 'FairPlay' },
  { match: /^com\.microsoft\.playready$/i, name: 'PlayReady' },
  { match: /^com\.widevine\.alpha$/i, name: 'Widevine' },
];

/** `identity` is the only KEYFORMAT that is not an EME key system. */
const IDENTITY_KEYFORMAT = 'identity';

/** HLS methods that carry no encryption at all. */
const UNENCRYPTED_METHODS = new Set(['none', '']);

function describeScheme(scheme: string | null): string {
  if (scheme === null || scheme.trim() === '') return 'an unnamed key system';
  const known = KNOWN_SCHEMES.find((entry) => entry.match.test(scheme.trim()));
  return known ? known.name : scheme.trim();
}

function refuse(scheme: string, reason: string): ProtectionStatus {
  return { protected: true, scheme, reason };
}

/**
 * How useful a refusal message is to the person reading it. Naming Widevine
 * beats saying "a ContentProtection scheme": a manifest routinely carries a
 * generic `mp4protection` element *before* the one that names the key system,
 * and reporting whichever came first in document order would consistently show
 * the less informative of the two.
 *
 * This ranking only chooses between refusals. It can never turn one into an
 * allow — `inspectProtection` refuses if *any* verdict refuses, whatever the
 * score.
 */
function specificity(item: ProtectionEvidence): number {
  switch (item.source) {
    case 'dash-content-protection':
      if (item.hasPssh) return 3;
      return item.schemeIdUri !== null && isNamedKeySystem(item.schemeIdUri) ? 2 : 1;
    case 'dash-pssh':
      return 2;
    case 'hls-key':
      return item.keyFormat !== null && item.keyFormat.toLowerCase() !== IDENTITY_KEYFORMAT ? 2 : 1;
    default:
      return 0;
  }
}

/** True for a scheme id that names an actual key system, not generic CENC. */
function isNamedKeySystem(scheme: string): boolean {
  const trimmed = scheme.trim();
  return KNOWN_SCHEMES.some(
    (entry) => entry.match.test(trimmed) && entry.name !== 'MPEG Common Encryption',
  );
}

/**
 * The single decision point. Returns `{ protected: true }` if *any* piece of
 * evidence indicates protection, reporting the most informative of the reasons.
 */
export function inspectProtection(evidence: readonly ProtectionEvidence[]): ProtectionStatus {
  let best: ProtectionStatus | null = null;
  let bestScore = -1;

  for (const item of evidence) {
    const verdict = judge(item);
    if (!verdict.protected) continue;

    const score = specificity(item);
    if (score > bestScore) {
      best = verdict;
      bestScore = score;
    }
  }

  return best ?? { protected: false };
}

function judge(item: ProtectionEvidence): ProtectionStatus {
  switch (item.source) {
    case 'dash-pssh':
      return refuse(
        'pssh',
        'The manifest carries a PSSH initialisation box, which only exists to feed a DRM key system.',
      );

    case 'dash-content-protection': {
      // Any ContentProtection element at all is disqualifying (PLAN §5.5),
      // including schemes we do not recognise.
      const name = describeScheme(item.schemeIdUri);
      const scheme = item.schemeIdUri ?? 'unknown';
      if (item.hasPssh) {
        return refuse(
          scheme,
          `The manifest declares ${name} protection with an embedded PSSH box.`,
        );
      }
      return refuse(scheme, `The manifest declares a ContentProtection scheme (${name}).`);
    }

    case 'hls-key': {
      const method = (item.method ?? '').trim().toLowerCase();
      const keyFormat = item.keyFormat?.trim() ?? null;

      // METHOD=NONE means this tag explicitly turns encryption off.
      if (UNENCRYPTED_METHODS.has(method)) {
        // …unless it also names a key system, which would be contradictory.
        // Fail closed on the contradiction rather than trusting METHOD.
        if (keyFormat !== null && keyFormat.toLowerCase() !== IDENTITY_KEYFORMAT) {
          return refuse(
            keyFormat,
            `${item.tag} names the key system ${describeScheme(keyFormat)} despite METHOD=NONE.`,
          );
        }
        return { protected: false };
      }

      // A KEYFORMAT other than `identity` is by definition an EME key system.
      if (keyFormat !== null && keyFormat.toLowerCase() !== IDENTITY_KEYFORMAT) {
        return refuse(keyFormat, `${item.tag} names the key system ${describeScheme(keyFormat)}.`);
      }

      if (method === 'sample-aes' || method === 'sample-aes-ctr' || method === 'sample-aes-cenc') {
        return refuse(
          `HLS ${method.toUpperCase()}`,
          `${item.tag} uses ${method.toUpperCase()}, which is sample-level encryption backed by a DRM key system.`,
        );
      }

      if (method === 'aes-128') {
        // Deliberate over-refusal — see the module comment and
        // docs/architecture.md for why this project draws the line here.
        return refuse(
          'HLS AES-128',
          `${item.tag} uses AES-128 encryption. sluice does not decrypt encrypted streams, even when the key is served openly.`,
        );
      }

      // An encryption method we do not recognise. Fail closed.
      return refuse(
        `HLS ${item.method ?? 'unknown'}`,
        `${item.tag} uses an unrecognised encryption method (${item.method ?? 'unspecified'}).`,
      );
    }

    default: {
      // Exhaustiveness: a new evidence kind must be handled explicitly rather
      // than silently treated as safe.
      const unexpected: never = item;
      return refuse('unknown', `Unrecognised protection evidence: ${JSON.stringify(unexpected)}`);
    }
  }
}

/** Convenience for the UI: a short, user-facing label. */
export function protectionLabel(status: ProtectionStatus): string | null {
  return status.protected ? `Protected content — ${status.scheme}` : null;
}
