// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Line-oriented HLS lexer — RFC 8216 §4.1.
 *
 * A playlist is a sequence of lines, each of which is a tag, a comment, a URI,
 * or blank. Turning that into typed lines first is what keeps the parser from
 * becoming regex soup: the parser deals in `Line`s, never in raw text.
 */

export type Line =
  /** `#EXT-X-FOO` or `#EXT-X-FOO:value`. */
  | { kind: 'tag'; name: string; value: string | null; lineNumber: number }
  /** A `#` line that is not a tag. */
  | { kind: 'comment'; text: string; lineNumber: number }
  /** Anything else: a segment or playlist URI. */
  | { kind: 'uri'; value: string; lineNumber: number };

/**
 * Splits playlist text into typed lines.
 *
 * Blank lines are dropped. A BOM is stripped — some packagers emit one, and it
 * would otherwise break the `#EXTM3U` check on the very first line.
 */
export function lex(text: string): Line[] {
  const lines: Line[] = [];
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  // Split on CRLF, LF or a bare CR; all three appear in the wild.
  const rawLines = withoutBom.split(/\r\n|\n|\r/);

  for (const [index, rawLine] of rawLines.entries()) {
    const line = rawLine.trim();
    const lineNumber = index + 1;
    if (line === '') continue;

    if (line.startsWith('#')) {
      if (line.startsWith('#EXT')) {
        const colon = line.indexOf(':');
        if (colon === -1) {
          lines.push({ kind: 'tag', name: line.slice(1), value: null, lineNumber });
        } else {
          lines.push({
            kind: 'tag',
            name: line.slice(1, colon),
            value: line.slice(colon + 1),
            lineNumber,
          });
        }
      } else {
        lines.push({ kind: 'comment', text: line.slice(1), lineNumber });
      }
      continue;
    }

    lines.push({ kind: 'uri', value: line, lineNumber });
  }

  return lines;
}

/** True when the text starts with the required `#EXTM3U` tag. */
export function hasM3uHeader(lines: readonly Line[]): boolean {
  const first = lines[0];
  return first?.kind === 'tag' && first.name === 'EXTM3U';
}
