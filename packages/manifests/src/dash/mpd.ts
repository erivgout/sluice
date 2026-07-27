// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * DASH MPD parser — PLAN §5.4, ISO/IEC 23009-1.
 *
 * The shape is `MPD > Period > AdaptationSet > Representation`, with almost
 * every attribute inheritable down that chain and three different ways to
 * describe segments (`SegmentTemplate`, `SegmentList`, `SegmentBase`).
 *
 * The thing that matters downstream: audio and video are separate
 * Representations. Picking "1080p" means two download streams that ffmpeg has to
 * mux back together — there is no single file to fetch.
 */
import { inspectProtection } from '../protection';
import type { ProtectionEvidence } from '../protection';
import type { ContentType, ProtectionStatus, Segment, Variant } from '../types';
import { resolveBaseUrl, resolveUrl } from '../url';
import { parseIso8601Duration } from './duration';
import { expandTimeline, fillTemplate } from './template';
import type { TimelineSegment } from './template';
import { attr, attrNumber, childrenNamed, descendantsNamed, firstChild, parseXml } from './xml';
import type { XmlElement } from './xml';

export type DashManifest = {
  /** `type="dynamic"` — a live stream, unsupported in v1. */
  live: boolean;
  durationSec: number | null;
  variants: Variant[];
  protection: ProtectionStatus;
  /** Total Period count; v1 only reads the first. */
  periodCount: number;
  warnings: string[];
};

export class DashParseError extends Error {
  override readonly name = 'DashParseError';
}

/** Default `SegmentTemplate` timescale when the attribute is absent (spec). */
const DEFAULT_TIMESCALE = 1;

export function parseMpd(xml: string, manifestUrl: string): DashManifest {
  let root: XmlElement;
  try {
    root = parseXml(xml);
  } catch (error) {
    throw new DashParseError(
      `Could not parse the MPD: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (root.localName !== 'MPD') {
    throw new DashParseError(`Expected an <MPD> root element, found <${root.name}>.`);
  }

  const warnings: string[] = [];
  const evidence = collectProtectionEvidence(root);
  const live = (attr(root, 'type') ?? 'static').toLowerCase() === 'dynamic';
  const durationSec = parseIso8601Duration(attr(root, 'mediaPresentationDuration'));

  if (live) {
    warnings.push('This is a live stream (type="dynamic"), which sluice does not support in v1.');
  }

  // BaseURL inheritance starts at the manifest's own URL.
  const mpdBase = resolveBaseUrl(firstChild(root, 'BaseURL')?.text ?? null, manifestUrl);

  const periods = childrenNamed(root, 'Period');
  if (periods.length === 0) {
    throw new DashParseError('The MPD contains no <Period> elements.');
  }
  // PLAN §5.4: v1 may take Period 0, but must warn rather than silently truncate.
  if (periods.length > 1) {
    warnings.push(
      `This manifest has ${periods.length} periods; sluice v1 reads only the first. ` +
        'The download will be shorter than the full presentation.',
    );
  }

  const period = periods[0];
  if (period === undefined) throw new DashParseError('The MPD contains no <Period> elements.');

  const periodBase = resolveBaseUrl(firstChild(period, 'BaseURL')?.text ?? null, mpdBase);
  const periodDurationSec = parseIso8601Duration(attr(period, 'duration')) ?? durationSec;

  const variants: Variant[] = [];
  for (const adaptationSet of childrenNamed(period, 'AdaptationSet')) {
    const setBase = resolveBaseUrl(firstChild(adaptationSet, 'BaseURL')?.text ?? null, periodBase);

    for (const representation of childrenNamed(adaptationSet, 'Representation')) {
      const variant = toVariant({
        representation,
        adaptationSet,
        base: setBase,
        periodDurationSec,
        index: variants.length,
        warnings,
      });
      if (variant) variants.push(variant);
    }
  }

  if (variants.length === 0) {
    warnings.push('No usable Representations were found in the first period.');
  }

  return {
    live,
    durationSec,
    variants,
    protection: inspectProtection(evidence),
    periodCount: periods.length,
    warnings,
  };
}

// --- Protection ------------------------------------------------------------

/**
 * Scans the whole document, not just the first period. A manifest that protects
 * only some Representations is still protected content, and reading only what we
 * intend to download would let protection hide in a period we skipped.
 */
function collectProtectionEvidence(root: XmlElement): ProtectionEvidence[] {
  const evidence: ProtectionEvidence[] = [];

  for (const element of descendantsNamed(root, 'ContentProtection')) {
    evidence.push({
      source: 'dash-content-protection',
      schemeIdUri: attr(element, 'schemeIdUri'),
      value: attr(element, 'value'),
      hasPssh: descendantsNamed(element, 'pssh').length > 0,
    });
  }

  // A pssh outside any ContentProtection element still means DRM.
  const orphanPssh = descendantsNamed(root, 'pssh').length;
  if (orphanPssh > 0 && evidence.length === 0) {
    evidence.push({ source: 'dash-pssh' });
  }

  return evidence;
}

// --- Representations -------------------------------------------------------

type VariantContext = {
  representation: XmlElement;
  adaptationSet: XmlElement;
  base: string;
  periodDurationSec: number | null;
  index: number;
  warnings: string[];
};

/** Attribute lookup that falls back from Representation to AdaptationSet. */
function inherited(context: VariantContext, name: string): string | null {
  return attr(context.representation, name) ?? attr(context.adaptationSet, name);
}

function inheritedNumber(context: VariantContext, name: string): number | null {
  return attrNumber(context.representation, name) ?? attrNumber(context.adaptationSet, name);
}

function toVariant(context: VariantContext): Variant | null {
  const { representation, warnings } = context;
  const id = attr(representation, 'id') ?? `r${context.index}`;
  const bandwidth = attrNumber(representation, 'bandwidth');
  const mimeType = inherited(context, 'mimeType');
  const contentType = classifyContentType(context, mimeType);

  const base = resolveBaseUrl(firstChild(representation, 'BaseURL')?.text ?? null, context.base);

  const built = buildSegments({ ...context, base }, { id, bandwidth });
  if (built === null) {
    warnings.push(`Representation "${id}" uses no recognised segment description and was skipped.`);
    return null;
  }

  const durationSec = context.periodDurationSec;

  return {
    id,
    url: base,
    contentType,
    codec: inherited(context, 'codecs'),
    width: inheritedNumber(context, 'width'),
    height: inheritedNumber(context, 'height'),
    bandwidth,
    durationSec,
    estimatedBytes:
      bandwidth !== null && durationSec !== null ? Math.round((bandwidth / 8) * durationSec) : null,
    segments: built.segments,
    initSegment: built.initSegment,
  };
}

function classifyContentType(context: VariantContext, mimeType: string | null): ContentType {
  const declared = inherited(context, 'contentType')?.toLowerCase();
  if (declared === 'video') return 'video';
  if (declared === 'audio') return 'audio';

  const mime = mimeType?.toLowerCase() ?? '';
  if (mime.startsWith('video/')) {
    // A video mime type with an audio codec alongside means muxed content.
    const codecs = inherited(context, 'codecs')?.toLowerCase() ?? '';
    return codecs.includes(',') ? 'muxed' : 'video';
  }
  if (mime.startsWith('audio/')) return 'audio';

  // Falling back to video keeps an unlabelled Representation selectable rather
  // than dropping it; the mux step tolerates a mislabelled single track.
  return 'video';
}

// --- Segment descriptions --------------------------------------------------

type BuiltSegments = { segments: Segment[]; initSegment: Segment | null };

function buildSegments(
  context: VariantContext & { base: string },
  meta: { id: string; bandwidth: number | null },
): BuiltSegments | null {
  const { representation, adaptationSet } = context;

  const template =
    firstChild(representation, 'SegmentTemplate') ?? firstChild(adaptationSet, 'SegmentTemplate');
  if (template) return fromTemplate(context, meta, template);

  const list =
    firstChild(representation, 'SegmentList') ?? firstChild(adaptationSet, 'SegmentList');
  if (list) return fromList(context, list);

  const segmentBase =
    firstChild(representation, 'SegmentBase') ?? firstChild(adaptationSet, 'SegmentBase');
  if (segmentBase) return fromBase(context, segmentBase);

  // A Representation with a BaseURL and nothing else is a single self-contained
  // file — the "onDemand" profile.
  if (firstChild(representation, 'BaseURL')) {
    return {
      segments: [{ url: context.base, byteRange: null, durationSec: null, sequence: 0 }],
      initSegment: null,
    };
  }

  return null;
}

function fromTemplate(
  context: VariantContext & { base: string },
  meta: { id: string; bandwidth: number | null },
  template: XmlElement,
): BuiltSegments {
  const timescale = attrNumber(template, 'timescale') ?? DEFAULT_TIMESCALE;
  const startNumber = attrNumber(template, 'startNumber') ?? 1;
  const values = { representationId: meta.id, bandwidth: meta.bandwidth };

  const initialization = attr(template, 'initialization');
  const initSegment: Segment | null =
    initialization === null
      ? null
      : {
          url: resolveUrl(fillTemplate(initialization, values), context.base),
          byteRange: null,
          durationSec: null,
          sequence: -1,
        };

  const media = attr(template, 'media');
  if (media === null) return { segments: [], initSegment };

  const timeline = firstChild(template, 'SegmentTimeline');
  const segments: Segment[] = [];

  if (timeline) {
    const entries: TimelineSegment[] = childrenNamed(timeline, 'S').map((s) => {
      const entry: TimelineSegment = { d: attrNumber(s, 'd') ?? 0 };
      // `t` and `r` are genuinely optional: an absent `t` continues from the
      // previous entry, and an absent `r` means no repeat. Neither may be
      // defaulted to a number, so they are only set when present.
      const t = attrNumber(s, 't');
      if (t !== null) entry.t = t;
      const r = attrNumber(s, 'r');
      if (r !== null) entry.r = r;
      return entry;
    });

    const expanded = expandTimeline(entries, {
      startNumber,
      timescale,
      periodDurationSec: context.periodDurationSec,
    });

    for (const [index, entry] of expanded.entries()) {
      segments.push({
        url: resolveUrl(
          fillTemplate(media, { ...values, number: entry.number, time: entry.time }),
          context.base,
        ),
        byteRange: null,
        durationSec: entry.duration / timescale,
        sequence: index,
      });
    }

    return { segments, initSegment };
  }

  // No timeline: a fixed segment duration covering the period.
  const duration = attrNumber(template, 'duration');
  if (duration === null || duration <= 0 || context.periodDurationSec === null) {
    context.warnings.push(
      `Representation "${meta.id}" uses SegmentTemplate without a SegmentTimeline or a usable ` +
        'duration, so its segment list could not be derived.',
    );
    return { segments: [], initSegment };
  }

  const segmentDurationSec = duration / timescale;
  const count = Math.ceil(context.periodDurationSec / segmentDurationSec);
  for (let index = 0; index < count; index++) {
    const number = startNumber + index;
    segments.push({
      url: resolveUrl(
        fillTemplate(media, { ...values, number, time: index * duration }),
        context.base,
      ),
      byteRange: null,
      durationSec: segmentDurationSec,
      sequence: index,
    });
  }

  return { segments, initSegment };
}

function fromList(context: VariantContext & { base: string }, list: XmlElement): BuiltSegments {
  const timescale = attrNumber(list, 'timescale') ?? DEFAULT_TIMESCALE;
  const duration = attrNumber(list, 'duration');

  const initialization = firstChild(list, 'Initialization');
  const initSource = initialization ? attr(initialization, 'sourceURL') : null;
  const initSegment: Segment | null =
    initialization === null
      ? null
      : {
          url: initSource === null ? context.base : resolveUrl(initSource, context.base),
          byteRange: parseRange(attr(initialization, 'range')),
          durationSec: null,
          sequence: -1,
        };

  const segments = childrenNamed(list, 'SegmentURL').map((entry, index): Segment => {
    const media = attr(entry, 'media');
    return {
      url: media === null ? context.base : resolveUrl(media, context.base),
      byteRange: parseRange(attr(entry, 'mediaRange')),
      durationSec: duration === null ? null : duration / timescale,
      sequence: index,
    };
  });

  return { segments, initSegment };
}

/**
 * `SegmentBase` describes one file addressed by byte ranges. The index range
 * points at a `sidx` box that would have to be fetched and parsed to enumerate
 * sub-segments; v1 treats the file as a single unit instead, which downloads
 * correctly and is simply less granular.
 */
function fromBase(
  context: VariantContext & { base: string },
  segmentBase: XmlElement,
): BuiltSegments {
  const initialization = firstChild(segmentBase, 'Initialization');
  const initSource = initialization ? attr(initialization, 'sourceURL') : null;

  const initSegment: Segment | null =
    initialization === null
      ? null
      : {
          url: initSource === null ? context.base : resolveUrl(initSource, context.base),
          byteRange: parseRange(attr(initialization, 'range')),
          durationSec: null,
          sequence: -1,
        };

  return {
    segments: [
      {
        url: context.base,
        byteRange: null,
        durationSec: context.periodDurationSec,
        sequence: 0,
      },
    ],
    initSegment,
  };
}

/** `start-end` (inclusive, as in an HTTP Range header) -> offset/length. */
function parseRange(value: string | null): { offset: number; length: number } | null {
  if (value === null) return null;
  const match = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(value);
  if (!match) return null;
  const start = Number.parseInt(match[1] ?? '', 10);
  const end = Number.parseInt(match[2] ?? '', 10);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { offset: start, length: end - start + 1 };
}
