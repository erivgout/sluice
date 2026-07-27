// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
export { parseMpd, DashParseError } from './mpd';
export type { DashManifest } from './mpd';
export { parseXml, XmlParseError, decodeEntities } from './xml';
export type { XmlElement } from './xml';
export { parseIso8601Duration } from './duration';
export { fillTemplate, expandTimeline } from './template';
export type { TemplateValues, TimelineEntry, TimelineSegment } from './template';
