// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later

export type SocketTokenRequest = {
  namespace: string;
  ackId: number;
  payload: Record<string, unknown>;
};

/**
 * Socket.IO puts an event with an acknowledgement on the wire as:
 *   42[/namespace,]<ack id>["event", payload]
 *
 * The leading 4 is Engine.IO's "message" packet and 2 is Socket.IO's "event".
 */
export function parseSocketTokenRequest(data: string): SocketTokenRequest | null {
  const match = /^42(?:(\/[^,]+),)?(\d+)(\[.*\])$/s.exec(data);
  if (!match) return null;

  try {
    const event = JSON.parse(match[3] ?? '') as unknown;
    if (
      !Array.isArray(event) ||
      event[0] !== 'getToken' ||
      typeof event[1] !== 'object' ||
      event[1] === null
    ) {
      return null;
    }
    return {
      namespace: match[1] ?? '',
      ackId: Number(match[2]),
      payload: event[1] as Record<string, unknown>,
    };
  } catch {
    return null;
  }
}

export function encodeSocketTokenRequest(
  namespace: string,
  ackId: number,
  payload: Record<string, unknown>,
): string {
  const namespacePrefix = namespace ? `${namespace},` : '';
  return `42${namespacePrefix}${ackId}${JSON.stringify(['getToken', payload])}`;
}

export type SocketTokenAck = {
  namespace: string;
  ackId: number;
  result: unknown;
};

export function parseSocketTokenAck(data: string): SocketTokenAck | null {
  const match = /^43(?:(\/[^,]+),)?(\d+)(\[.*\])$/s.exec(data);
  if (!match) return null;

  try {
    const values = JSON.parse(match[3] ?? '') as unknown;
    if (!Array.isArray(values)) return null;
    return {
      namespace: match[1] ?? '',
      ackId: Number(match[2]),
      result: values[0],
    };
  } catch {
    return null;
  }
}

export type SegmentDescriptor = {
  variant: string;
  segIdx: number;
  track: number;
  pathname: string;
};

export function describeSegment(url: string): SegmentDescriptor | null {
  try {
    const pathname = new URL(url).pathname;
    const match = /\.mkv_(\d+)_(\d+)-(\d+)\.m4s$/i.exec(pathname);
    if (!match) return null;
    return {
      variant: match[1] ?? '',
      segIdx: Number.parseInt(match[2] ?? '', 10),
      track: Number.parseInt(match[3] ?? '', 10),
      pathname,
    };
  } catch {
    return null;
  }
}

export function withFreshSegmentToken(url: string, token: string, sessionId: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('token', token);
  parsed.searchParams.set('requestType', 'segment');
  parsed.searchParams.set('sessionId', sessionId);
  parsed.searchParams.set('segmentPath', parsed.pathname);
  return parsed.toString();
}
