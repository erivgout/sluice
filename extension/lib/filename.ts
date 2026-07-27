// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Filename sanitisation, mirroring `paths.SafeFilename` in the native host.
 *
 * Both sides need it: the extension builds the name it asks `chrome.downloads`
 * for, and the host independently validates whatever it is handed. Neither
 * trusts the other — the host's copy is the security boundary, this one is so
 * the user gets a sensible name rather than a rejection.
 */

const MAX_BASE = 120;

const RESERVED = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

/**
 * Turns a title into a filename. The result never contains a path separator, so
 * it cannot escape the directory it is joined to.
 */
export function SafeFilename(title: string, extension: string): string {
  let base = '';
  for (const character of title) {
    const code = character.codePointAt(0) ?? 0;
    // Control characters vanish; characters that are reserved on Windows — or
    // that would turn this into a path — become a dash.
    if (code < 32 || code === 127) continue;
    base += '<>:"/\\|?*'.includes(character) ? '-' : character;
  }

  base = base.trim();
  // Windows silently strips trailing dots and spaces, which would make "a." and
  // "a" the same file.
  base = base.replace(/[. ]+$/, '');
  if (base === '') base = 'download';
  if (base.length > MAX_BASE) base = base.slice(0, MAX_BASE).replace(/[. ]+$/, '');
  if (RESERVED.has(base.toLowerCase())) base = `_${base}`;

  const suffix = extension.replace(/^\./, '');
  return suffix === '' ? base : `${base}.${suffix}`;
}
