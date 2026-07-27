// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * HLS attribute lists — RFC 8216 §4.2.
 *
 * `KEY=value,KEY="quoted, with a comma",KEY=0xAB,KEY=1920x1080`
 *
 * A scanner, not `split(',')`: quoted values legitimately contain commas, which
 * is exactly the case that a naive split gets wrong. CODECS="avc1.4d401f,mp4a.40.2"
 * is the everyday example.
 */

export type AttributeList = ReadonlyMap<string, string>;

/**
 * Splits an attribute list into name/value pairs. Values keep their original
 * text except that surrounding quotes are stripped; interpretation is the
 * caller's job via the typed readers below.
 *
 * Malformed input is tolerated rather than rejected — a manifest with one bad
 * attribute should still yield its other attributes.
 */
export function parseAttributeList(input: string): AttributeList {
  const attributes = new Map<string, string>();

  let index = 0;
  const length = input.length;

  while (index < length) {
    // Skip separators and whitespace between attributes.
    while (index < length && (input[index] === ',' || /\s/.test(input[index] ?? ''))) index++;
    if (index >= length) break;

    // Attribute name runs up to '='.
    const nameStart = index;
    while (index < length && input[index] !== '=' && input[index] !== ',') index++;
    const name = input.slice(nameStart, index).trim();

    if (index >= length || input[index] === ',') {
      // A bare token with no '='. Skip it; there is nothing to record.
      continue;
    }
    index++; // consume '='

    let value: string;
    if (input[index] === '"') {
      index++; // consume opening quote
      const valueStart = index;
      while (index < length && input[index] !== '"') index++;
      value = input.slice(valueStart, index);
      if (index < length) index++; // consume closing quote
      // Skip anything up to the next comma (there should be nothing).
      while (index < length && input[index] !== ',') index++;
    } else {
      const valueStart = index;
      while (index < length && input[index] !== ',') index++;
      value = input.slice(valueStart, index).trim();
    }

    if (name !== '') attributes.set(name.toUpperCase(), value);
  }

  return attributes;
}

/** Quoted or enumerated string, or `null` when absent. */
export function attrString(attributes: AttributeList, name: string): string | null {
  return attributes.get(name) ?? null;
}

/** Decimal integer, or `null` when absent or unparseable. */
export function attrInt(attributes: AttributeList, name: string): number | null {
  const raw = attributes.get(name);
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  // Hexadecimal sequences are a distinct HLS type; accept them here too.
  const parsed = /^0[xX]/.test(trimmed)
    ? Number.parseInt(trimmed, 16)
    : Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Decimal floating point, or `null` when absent or unparseable. */
export function attrFloat(attributes: AttributeList, name: string): number | null {
  const raw = attributes.get(name);
  if (raw === undefined) return null;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/** `1920x1080` -> `{ width: 1920, height: 1080 }`. */
export function attrResolution(
  attributes: AttributeList,
  name: string,
): { width: number; height: number } | null {
  const raw = attributes.get(name);
  if (raw === undefined) return null;
  const match = /^\s*(\d+)\s*[xX]\s*(\d+)\s*$/.exec(raw);
  if (!match) return null;
  const width = Number.parseInt(match[1] ?? '', 10);
  const height = Number.parseInt(match[2] ?? '', 10);
  return Number.isFinite(width) && Number.isFinite(height) ? { width, height } : null;
}

/** `YES` / `NO` enumerated attribute. */
export function attrBool(attributes: AttributeList, name: string): boolean | null {
  const raw = attributes.get(name);
  if (raw === undefined) return null;
  const value = raw.trim().toUpperCase();
  if (value === 'YES') return true;
  if (value === 'NO') return false;
  return null;
}
