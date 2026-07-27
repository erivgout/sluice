// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * A small XML parser, for MPD manifests.
 *
 * PLAN §5.4 says: do not regex XML. It does not, so this is a real scanner —
 * it tracks quoting, comments and CDATA rather than pattern-matching tags.
 *
 * Why hand-written rather than `DOMParser` or an XML library:
 *
 *   - `packages/manifests` is dependency-free by design, and stays testable in
 *     plain Node.
 *   - `DOMParser` does not exist in an MV3 service worker. Depending on it would
 *     force every DASH parse through an offscreen document, which is a lot of
 *     plumbing to avoid ~200 lines.
 *
 * This handles the subset MPD actually uses: elements, attributes, text,
 * comments, CDATA, self-closing tags, processing instructions, and the five
 * predefined entities plus numeric character references. It does not do DTDs,
 * entity declarations or namespace resolution — prefixes are kept verbatim on
 * the name, which is what the MPD parser wants anyway (`cenc:pssh`).
 */

export type XmlElement = {
  /** Tag name including any prefix, e.g. `cenc:pssh`. */
  name: string;
  /** Local name with the prefix stripped, e.g. `pssh`. */
  localName: string;
  attributes: ReadonlyMap<string, string>;
  children: XmlElement[];
  /** Concatenated direct text content, trimmed. */
  text: string;
};

export class XmlParseError extends Error {
  override readonly name = 'XmlParseError';
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Expands the predefined entities and numeric character references. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;

  let out = '';
  let index = 0;
  while (index < text.length) {
    const amp = text.indexOf('&', index);
    if (amp === -1) {
      out += text.slice(index);
      break;
    }
    out += text.slice(index, amp);

    const semicolon = text.indexOf(';', amp);
    // A bare '&' is not an entity; emit it literally rather than throwing.
    if (semicolon === -1 || semicolon - amp > 12) {
      out += '&';
      index = amp + 1;
      continue;
    }

    const body = text.slice(amp + 1, semicolon);
    if (body.startsWith('#')) {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      out += Number.isFinite(code) && code >= 0 ? String.fromCodePoint(code) : `&${body};`;
    } else {
      out += ENTITIES[body] ?? `&${body};`;
    }
    index = semicolon + 1;
  }
  return out;
}

const NAME_START = /[A-Za-z_:]/;
const NAME_CHAR = /[-A-Za-z0-9._:]/;

/**
 * Parses an XML document and returns its root element.
 *
 * Throws `XmlParseError` on input that is not recoverable — an unclosed tag, a
 * mismatched end tag, or no root element at all. Malformed *content* inside a
 * well-formed structure is tolerated.
 */
export function parseXml(source: string): XmlElement {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  let index = 0;

  /** Elements currently open, innermost last. */
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;

  const fail = (message: string): never => {
    const line = text.slice(0, index).split('\n').length;
    throw new XmlParseError(`${message} (line ${line})`);
  };

  const readName = (): string => {
    const start = index;
    if (index < text.length && NAME_START.test(text[index] ?? '')) {
      index++;
      while (index < text.length && NAME_CHAR.test(text[index] ?? '')) index++;
    }
    if (index === start) fail('Expected an element or attribute name');
    return text.slice(start, index);
  };

  const skipSpace = (): void => {
    while (index < text.length && /\s/.test(text[index] ?? '')) index++;
  };

  while (index < text.length) {
    const lessThan = text.indexOf('<', index);

    if (lessThan === -1) break;

    // Text content between tags belongs to the innermost open element.
    if (lessThan > index) {
      const chunk = text.slice(index, lessThan);
      const open = stack.at(-1);
      if (open && chunk.trim() !== '') open.text += decodeEntities(chunk);
    }
    index = lessThan + 1;

    // <?xml … ?> and other processing instructions.
    if (text[index] === '?') {
      const end = text.indexOf('?>', index);
      if (end === -1) fail('Unterminated processing instruction');
      index = end + 2;
      continue;
    }

    if (text[index] === '!') {
      // <!-- comment -->
      if (text.startsWith('!--', index)) {
        const end = text.indexOf('-->', index);
        if (end === -1) fail('Unterminated comment');
        index = end + 3;
        continue;
      }
      // <![CDATA[ … ]]> — content is literal, entities are not expanded.
      if (text.startsWith('![CDATA[', index)) {
        const end = text.indexOf(']]>', index);
        if (end === -1) fail('Unterminated CDATA section');
        const open = stack.at(-1);
        if (open) open.text += text.slice(index + 8, end);
        index = end + 3;
        continue;
      }
      // <!DOCTYPE …> — skipped wholesale, including any internal subset.
      const close = text.indexOf('>', index);
      if (close === -1) fail('Unterminated declaration');
      index = close + 1;
      continue;
    }

    // </name>
    if (text[index] === '/') {
      index++;
      const name = readName();
      skipSpace();
      if (text[index] !== '>') fail(`Malformed end tag </${name}`);
      index++;

      const open = stack.pop();
      if (!open) fail(`Unexpected end tag </${name}> with no open element`);
      else if (open.name !== name) fail(`End tag </${name}> does not match <${open.name}>`);
      continue;
    }

    // <name attr="value" …> or <name … />
    const name = readName();
    const attributes = new Map<string, string>();

    for (;;) {
      skipSpace();
      const char = text[index];
      if (char === undefined) fail(`Unterminated start tag <${name}`);
      if (char === '>' || char === '/') break;

      const attributeName = readName();
      skipSpace();
      if (text[index] !== '=') {
        // Valueless attribute: not legal XML, but recoverable.
        attributes.set(attributeName, '');
        continue;
      }
      index++;
      skipSpace();

      const quote = text[index];
      if (quote !== '"' && quote !== "'") fail(`Attribute ${attributeName} has an unquoted value`);
      index++;
      const valueStart = index;
      while (index < text.length && text[index] !== quote) index++;
      if (index >= text.length) fail(`Unterminated value for attribute ${attributeName}`);
      attributes.set(attributeName, decodeEntities(text.slice(valueStart, index)));
      index++;
    }

    const selfClosing = text[index] === '/';
    if (selfClosing) index++;
    if (text[index] !== '>') fail(`Malformed start tag <${name}`);
    index++;

    const element: XmlElement = {
      name,
      localName: name.includes(':') ? (name.split(':').at(-1) ?? name) : name,
      attributes,
      children: [],
      text: '',
    };

    const parent = stack.at(-1);
    if (parent) parent.children.push(element);
    else if (root === null) root = element;
    else fail(`Second root element <${name}>`);

    if (!selfClosing) stack.push(element);
  }

  if (stack.length > 0) {
    throw new XmlParseError(`Unclosed element <${stack.at(-1)?.name}>`);
  }
  if (root === null) {
    throw new XmlParseError('The document contains no elements');
  }

  // Text accumulated across chunks can carry surrounding whitespace.
  trimText(root);
  return root;
}

function trimText(element: XmlElement): void {
  element.text = element.text.trim();
  for (const child of element.children) trimText(child);
}

// --- Tree helpers ----------------------------------------------------------

/** Direct children with the given local name (namespace prefix ignored). */
export function childrenNamed(element: XmlElement, localName: string): XmlElement[] {
  return element.children.filter((child) => child.localName === localName);
}

/** First direct child with the given local name. */
export function firstChild(element: XmlElement, localName: string): XmlElement | null {
  return element.children.find((child) => child.localName === localName) ?? null;
}

/** Every descendant with the given local name, in document order. */
export function descendantsNamed(element: XmlElement, localName: string): XmlElement[] {
  const found: XmlElement[] = [];
  const walk = (node: XmlElement): void => {
    for (const child of node.children) {
      if (child.localName === localName) found.push(child);
      walk(child);
    }
  };
  walk(element);
  return found;
}

/** Attribute lookup ignoring any namespace prefix on the attribute name. */
export function attr(element: XmlElement, name: string): string | null {
  const direct = element.attributes.get(name);
  if (direct !== undefined) return direct;
  for (const [key, value] of element.attributes) {
    if (key.split(':').at(-1) === name) return value;
  }
  return null;
}

export function attrNumber(element: XmlElement, name: string): number | null {
  const raw = attr(element, name);
  if (raw === null) return null;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) ? parsed : null;
}
