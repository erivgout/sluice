/**
 * Unit tests for the pieces the parsers are built from. These exist because a
 * fixture-level failure tells you *that* something broke, not *where*.
 */
import { describe, expect, it } from 'vitest';
import {
  attrBool,
  attrInt,
  attrResolution,
  attrString,
  parseAttributeList,
} from '../src/hls/attributes';
import { hasM3uHeader, lex } from '../src/hls/lexer';
import {
  XmlParseError,
  attr,
  childrenNamed,
  decodeEntities,
  descendantsNamed,
  firstChild,
  parseXml,
} from '../src/dash/xml';
import { parseIso8601Duration } from '../src/dash/duration';
import { expandTimeline, fillTemplate } from '../src/dash/template';
import { resolveBaseUrl, resolveUrl } from '../src/url';

describe('HLS attribute lists', () => {
  it('keeps commas inside quoted values', () => {
    const attributes = parseAttributeList(
      'BANDWIDTH=1500000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=1280x720',
    );
    expect(attrInt(attributes, 'BANDWIDTH')).toBe(1500000);
    expect(attrString(attributes, 'CODECS')).toBe('avc1.4d401f,mp4a.40.2');
    expect(attrResolution(attributes, 'RESOLUTION')).toEqual({ width: 1280, height: 720 });
  });

  it('is case-insensitive on names and preserves value case', () => {
    const attributes = parseAttributeList('group-id="AуD",name="English"');
    expect(attributes.get('GROUP-ID')).toBe('AуD');
  });

  it('reads YES/NO booleans', () => {
    const attributes = parseAttributeList('DEFAULT=YES,AUTOSELECT=NO,FORCED=maybe');
    expect(attrBool(attributes, 'DEFAULT')).toBe(true);
    expect(attrBool(attributes, 'AUTOSELECT')).toBe(false);
    expect(attrBool(attributes, 'FORCED')).toBeNull();
    expect(attrBool(attributes, 'MISSING')).toBeNull();
  });

  it('reads hexadecimal sequences', () => {
    expect(attrInt(parseAttributeList('IV=0x1A'), 'IV')).toBe(26);
  });

  it('tolerates malformed input without losing the rest', () => {
    const attributes = parseAttributeList('GOOD=1,BROKEN,ALSOGOOD=2');
    expect(attrInt(attributes, 'GOOD')).toBe(1);
    expect(attrInt(attributes, 'ALSOGOOD')).toBe(2);
  });

  it('handles an empty list and an unterminated quote', () => {
    expect(parseAttributeList('').size).toBe(0);
    expect(attrString(parseAttributeList('URI="unterminated'), 'URI')).toBe('unterminated');
  });

  it('returns null for absent or unparseable values', () => {
    const attributes = parseAttributeList('A=notanumber');
    expect(attrInt(attributes, 'A')).toBeNull();
    expect(attrString(attributes, 'MISSING')).toBeNull();
    expect(attrResolution(parseAttributeList('R=widexhigh'), 'R')).toBeNull();
  });
});

describe('HLS lexer', () => {
  it('classifies tags, comments and URIs', () => {
    const lines = lex('#EXTM3U\n#EXT-X-VERSION:3\n# a comment\nseg.ts\n\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatchObject({ kind: 'tag', name: 'EXTM3U', value: null });
    expect(lines[1]).toMatchObject({ kind: 'tag', name: 'EXT-X-VERSION', value: '3' });
    expect(lines[2]).toMatchObject({ kind: 'comment' });
    expect(lines[3]).toMatchObject({ kind: 'uri', value: 'seg.ts' });
  });

  it('keeps colons inside a tag value', () => {
    const lines = lex('#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00.000Z');
    expect(lines[0]).toMatchObject({ value: '2026-01-01T00:00:00.000Z' });
  });

  it('splits on CRLF, LF and bare CR', () => {
    expect(lex('#EXTM3U\r\na.ts\nb.ts\rc.ts')).toHaveLength(4);
  });

  it('strips a BOM so the EXTM3U check still passes', () => {
    expect(hasM3uHeader(lex('﻿#EXTM3U\n'))).toBe(true);
    expect(hasM3uHeader(lex('# leading comment\n#EXTM3U\n'))).toBe(false);
  });
});

describe('URL resolution', () => {
  it('resolves against the manifest URL', () => {
    const base = 'https://cdn.invalid/a/b/index.m3u8';
    expect(resolveUrl('seg.ts', base)).toBe('https://cdn.invalid/a/b/seg.ts');
    expect(resolveUrl('../seg.ts', base)).toBe('https://cdn.invalid/a/seg.ts');
    expect(resolveUrl('/seg.ts', base)).toBe('https://cdn.invalid/seg.ts');
    expect(resolveUrl('https://other.invalid/x.ts', base)).toBe('https://other.invalid/x.ts');
    expect(resolveUrl('//other.invalid/x.ts', base)).toBe('https://other.invalid/x.ts');
  });

  it('returns the reference unchanged when the base is unusable', () => {
    expect(resolveUrl('seg.ts', 'not a url')).toBe('seg.ts');
  });

  it('accumulates nested BaseURLs and lets an absolute one win', () => {
    const root = 'https://cdn.invalid/m/manifest.mpd';
    const level1 = resolveBaseUrl('cdn/', root);
    const level2 = resolveBaseUrl('video/', level1);
    expect(level2).toBe('https://cdn.invalid/m/cdn/video/');
    expect(resolveBaseUrl('https://edge.invalid/p/', level2)).toBe('https://edge.invalid/p/');
    expect(resolveBaseUrl(null, level2)).toBe(level2);
    expect(resolveBaseUrl('   ', level2)).toBe(level2);
  });
});

describe('XML parser', () => {
  it('reads elements, attributes, nesting and text', () => {
    const root = parseXml('<a x="1"><b y="2">hello</b><b y="3"/></a>');
    expect(root.name).toBe('a');
    expect(attr(root, 'x')).toBe('1');
    expect(childrenNamed(root, 'b')).toHaveLength(2);
    expect(firstChild(root, 'b')?.text).toBe('hello');
  });

  it('strips namespace prefixes into localName but keeps the full name', () => {
    const root = parseXml('<MPD xmlns:cenc="urn:x"><cenc:pssh>data</cenc:pssh></MPD>');
    const pssh = root.children[0];
    expect(pssh?.name).toBe('cenc:pssh');
    expect(pssh?.localName).toBe('pssh');
    expect(descendantsNamed(root, 'pssh')).toHaveLength(1);
  });

  it('finds attributes regardless of their namespace prefix', () => {
    const root = parseXml('<a cenc:default_KID="k"/>');
    expect(attr(root, 'default_KID')).toBe('k');
  });

  it('skips the XML declaration, comments and doctype', () => {
    const root = parseXml(
      '<?xml version="1.0"?><!DOCTYPE a><!-- a comment with <b/> inside --><a><c/></a>',
    );
    expect(root.name).toBe('a');
    expect(root.children).toHaveLength(1);
  });

  it('treats CDATA as literal text', () => {
    const root = parseXml('<a><![CDATA[<not> & a tag]]></a>');
    expect(root.text).toBe('<not> & a tag');
  });

  it('decodes the predefined entities and character references', () => {
    expect(decodeEntities('a&amp;b&lt;c&gt;d&quot;e&apos;f')).toBe('a&b<c>d"e\'f');
    expect(decodeEntities('&#65;&#x42;')).toBe('AB');
    // A bare ampersand or an unknown entity is left alone rather than throwing.
    expect(decodeEntities('a & b')).toBe('a & b');
    expect(decodeEntities('&nosuchentity;')).toBe('&nosuchentity;');
  });

  it('accepts single-quoted attribute values', () => {
    expect(attr(parseXml("<a x='1'/>"), 'x')).toBe('1');
  });

  it('rejects structurally broken documents', () => {
    expect(() => parseXml('<a><b></a>')).toThrow(XmlParseError);
    expect(() => parseXml('<a>')).toThrow(XmlParseError);
    expect(() => parseXml('')).toThrow(XmlParseError);
    expect(() => parseXml('<a/><b/>')).toThrow(XmlParseError);
    expect(() => parseXml('<a x=unquoted/>')).toThrow(XmlParseError);
  });

  it('reports a line number so a broken manifest can be found', () => {
    expect(() => parseXml('<a>\n<b>\n</a>')).toThrow(/line 3/);
  });
});

describe('ISO 8601 durations', () => {
  it('reads the common forms', () => {
    expect(parseIso8601Duration('PT8.0S')).toBe(8);
    expect(parseIso8601Duration('PT1M')).toBe(60);
    expect(parseIso8601Duration('PT1H')).toBe(3600);
    expect(parseIso8601Duration('PT1H1M1.5S')).toBeCloseTo(3661.5, 6);
    expect(parseIso8601Duration('P1DT2H')).toBe(24 * 3600 + 2 * 3600);
    expect(parseIso8601Duration('P1W')).toBe(7 * 24 * 3600);
    expect(parseIso8601Duration('-PT30S')).toBe(-30);
  });

  it('returns null for absent or meaningless values', () => {
    expect(parseIso8601Duration(null)).toBeNull();
    expect(parseIso8601Duration(undefined)).toBeNull();
    expect(parseIso8601Duration('')).toBeNull();
    expect(parseIso8601Duration('P')).toBeNull();
    expect(parseIso8601Duration('8 seconds')).toBeNull();
    expect(parseIso8601Duration('PT')).toBeNull();
  });
});

describe('SegmentTemplate substitution', () => {
  it('substitutes each identifier', () => {
    const values = { representationId: 'v0', number: 7, time: 1234, bandwidth: 800000 };
    expect(fillTemplate('$RepresentationID$/$Number$.m4s', values)).toBe('v0/7.m4s');
    expect(fillTemplate('t-$Time$.m4s', values)).toBe('t-1234.m4s');
    expect(fillTemplate('$Bandwidth$/x', values)).toBe('800000/x');
  });

  it('applies printf width specifiers', () => {
    expect(fillTemplate('$Number%05d$', { number: 7 })).toBe('00007');
    expect(fillTemplate('$Number%d$', { number: 7 })).toBe('7');
    expect(fillTemplate('$Time%08d$', { time: 1234 })).toBe('00001234');
    // Already wider than the pad; must not be truncated.
    expect(fillTemplate('$Number%02d$', { number: 12345 })).toBe('12345');
  });

  it('treats $$ as a literal dollar sign', () => {
    expect(fillTemplate('cost$$-$Number$', { number: 1 })).toBe('cost$-1');
    expect(fillTemplate('$$', {})).toBe('$');
  });

  it('leaves an unfilled or unknown identifier verbatim rather than inventing a URL', () => {
    expect(fillTemplate('$Number$.m4s', {})).toBe('$Number$.m4s');
    expect(fillTemplate('$Unknown$.m4s', { number: 1 })).toBe('$Unknown$.m4s');
    expect(fillTemplate('$Unterminated', { number: 1 })).toBe('$Unterminated');
  });

  it('passes through a template with no identifiers', () => {
    expect(fillTemplate('init.mp4', { number: 1 })).toBe('init.mp4');
  });
});

describe('SegmentTimeline expansion', () => {
  const options = { startNumber: 1, timescale: 1000 };

  it('continues the cursor when t is omitted', () => {
    const expanded = expandTimeline([{ t: 0, d: 4000 }, { d: 4000 }, { d: 4000 }], options);
    expect(expanded.map((entry) => entry.time)).toEqual([0, 4000, 8000]);
    expect(expanded.map((entry) => entry.number)).toEqual([1, 2, 3]);
  });

  it('treats r as "this entry plus r more"', () => {
    expect(expandTimeline([{ t: 0, d: 4000, r: 4 }], options)).toHaveLength(5);
    expect(expandTimeline([{ t: 0, d: 4000, r: 0 }], options)).toHaveLength(1);
  });

  it('resolves r=-1 against the period duration', () => {
    const expanded = expandTimeline([{ t: 0, d: 4000, r: -1 }], {
      ...options,
      periodDurationSec: 24,
    });
    expect(expanded).toHaveLength(6);
  });

  // Without a period duration there is no honest stopping point, and looping
  // would hang the parser. One segment is the conservative answer.
  it('emits a single entry for r=-1 with no period duration', () => {
    expect(expandTimeline([{ t: 0, d: 4000, r: -1 }], options)).toHaveLength(1);
  });

  it('restarts at an explicit t, leaving a gap', () => {
    const expanded = expandTimeline(
      [
        { t: 0, d: 4000 },
        { t: 20000, d: 4000 },
      ],
      options,
    );
    expect(expanded.map((entry) => entry.time)).toEqual([0, 20000]);
    // Numbering stays contiguous across the gap.
    expect(expanded.map((entry) => entry.number)).toEqual([1, 2]);
  });

  it('skips entries with a non-positive duration rather than looping', () => {
    expect(
      expandTimeline(
        [
          { t: 0, d: 0 },
          { t: 0, d: -5 },
        ],
        options,
      ),
    ).toHaveLength(0);
  });

  it('honours a non-default startNumber', () => {
    const expanded = expandTimeline([{ t: 0, d: 4000, r: 2 }], { ...options, startNumber: 100 });
    expect(expanded.map((entry) => entry.number)).toEqual([100, 101, 102]);
  });
});
