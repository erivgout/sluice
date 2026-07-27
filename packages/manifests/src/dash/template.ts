// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * DASH `SegmentTemplate` identifier substitution — ISO/IEC 23009-1 §5.3.9.4.4.
 *
 * A template looks like `chunk-stream$RepresentationID$-$Number%05d$.m4s`.
 * Four identifiers are defined — `$RepresentationID$`, `$Number$`, `$Time$`,
 * `$Bandwidth$` — and all but `RepresentationID` accept a printf-style width
 * specifier. `$$` is a literal dollar sign.
 *
 * The parsing is a scan between `$` delimiters rather than a global regex,
 * because `$$` must not be mistaken for the start of an identifier.
 */

export type TemplateValues = {
  representationId?: string | null;
  number?: number | null;
  time?: number | null;
  bandwidth?: number | null;
};

/** `%05d` -> pad `1` to `00001`. Anything else is emitted plainly. */
function applyFormat(value: number, format: string | null): string {
  if (format === null) return String(value);
  const match = /^%0?(\d+)([diouxX])$/.exec(format);
  if (!match) return String(value);

  const width = Number.parseInt(match[1] ?? '0', 10);
  const conversion = match[2];
  const base =
    conversion === 'x' || conversion === 'X'
      ? value.toString(16)
      : conversion === 'o'
        ? value.toString(8)
        : String(value);
  const cased = conversion === 'X' ? base.toUpperCase() : base;
  return cased.padStart(width, '0');
}

/**
 * Substitutes identifiers in a template. An identifier with no supplied value is
 * left verbatim, which makes a partially-filled template visible rather than
 * producing a plausible-looking wrong URL.
 */
export function fillTemplate(template: string, values: TemplateValues): string {
  let out = '';
  let index = 0;

  while (index < template.length) {
    const dollar = template.indexOf('$', index);
    if (dollar === -1) {
      out += template.slice(index);
      break;
    }
    out += template.slice(index, dollar);

    // `$$` is an escaped literal dollar.
    if (template[dollar + 1] === '$') {
      out += '$';
      index = dollar + 2;
      continue;
    }

    const close = template.indexOf('$', dollar + 1);
    if (close === -1) {
      // Unterminated identifier; emit the rest literally.
      out += template.slice(dollar);
      break;
    }

    const body = template.slice(dollar + 1, close);
    const percent = body.indexOf('%');
    const identifier = percent === -1 ? body : body.slice(0, percent);
    const format = percent === -1 ? null : body.slice(percent);

    out += substitute(identifier, format, values) ?? `$${body}$`;
    index = close + 1;
  }

  return out;
}

function substitute(
  identifier: string,
  format: string | null,
  values: TemplateValues,
): string | null {
  switch (identifier) {
    case 'RepresentationID':
      // Per spec this identifier takes no format specifier.
      return values.representationId ?? null;
    case 'Number':
      return values.number === null || values.number === undefined
        ? null
        : applyFormat(values.number, format);
    case 'Time':
      return values.time === null || values.time === undefined
        ? null
        : applyFormat(values.time, format);
    case 'Bandwidth':
      return values.bandwidth === null || values.bandwidth === undefined
        ? null
        : applyFormat(values.bandwidth, format);
    default:
      return null;
  }
}

/** One entry expanded from a `<SegmentTimeline>`. */
export type TimelineEntry = { time: number; duration: number; number: number };

export type TimelineSegment = { t?: number | undefined; d: number; r?: number | undefined };

/**
 * Expands `<SegmentTimeline>` `<S>` entries into concrete (time, duration) pairs.
 *
 * `t` is optional after the first entry and continues from the previous end.
 * `r` repeats the entry `r` additional times; `r="-1"` means "repeat until the
 * period ends", which needs `periodDurationSec` to terminate.
 */
export function expandTimeline(
  entries: readonly TimelineSegment[],
  options: { startNumber: number; timescale: number; periodDurationSec?: number | null },
): TimelineEntry[] {
  const expanded: TimelineEntry[] = [];
  const { startNumber, timescale } = options;
  const periodEnd =
    options.periodDurationSec === null || options.periodDurationSec === undefined
      ? null
      : options.periodDurationSec * timescale;

  let time = 0;
  let number = startNumber;

  for (const entry of entries) {
    if (entry.t !== undefined) time = entry.t;
    const duration = entry.d;
    if (!Number.isFinite(duration) || duration <= 0) continue;

    let repeats = entry.r ?? 0;
    if (repeats < 0) {
      // Repeat until the period is covered. Without a period duration there is
      // no honest answer, so emit the single entry rather than guessing.
      if (periodEnd === null) {
        repeats = 0;
      } else {
        repeats = Math.max(0, Math.ceil((periodEnd - time) / duration) - 1);
      }
    }

    for (let repeat = 0; repeat <= repeats; repeat++) {
      expanded.push({ time, duration, number });
      time += duration;
      number++;
    }
  }

  return expanded;
}
