// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * ISO 8601 durations, as used by MPD `mediaPresentationDuration`,
 * `minBufferTime`, `maxSegmentDuration` and friends.
 *
 * `PT8.0S`, `PT1H2M3.5S`, `P1DT2H`, `P1Y2M3DT4H5M6S`.
 *
 * Years and months are inherently ambiguous in seconds. They effectively never
 * appear in a media manifest, but rather than silently inventing a length we
 * use the conventional averages and let the caller keep the value — an
 * approximate duration on a hypothetical manifest beats a crash.
 */

const PATTERN =
  /^(-)?P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

const SECONDS_PER = {
  year: 365.25 * 24 * 60 * 60,
  month: 30.44 * 24 * 60 * 60,
  week: 7 * 24 * 60 * 60,
  day: 24 * 60 * 60,
  hour: 60 * 60,
  minute: 60,
} as const;

/** Returns seconds, or `null` when the value is absent or unparseable. */
export function parseIso8601Duration(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;

  const match = PATTERN.exec(trimmed);
  if (!match) return null;

  const [, sign, years, months, weeks, days, hours, minutes, seconds] = match;

  // `P` alone matches the pattern but designates nothing.
  if (
    years === undefined &&
    months === undefined &&
    weeks === undefined &&
    days === undefined &&
    hours === undefined &&
    minutes === undefined &&
    seconds === undefined
  ) {
    return null;
  }

  const total =
    num(years) * SECONDS_PER.year +
    num(months) * SECONDS_PER.month +
    num(weeks) * SECONDS_PER.week +
    num(days) * SECONDS_PER.day +
    num(hours) * SECONDS_PER.hour +
    num(minutes) * SECONDS_PER.minute +
    num(seconds);

  return sign === '-' ? -total : total;
}

function num(value: string | undefined): number {
  if (value === undefined) return 0;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
