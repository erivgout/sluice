// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  describeSegment,
  encodeSocketTokenRequest,
  isPlaylistUrl,
  parseSocketTokenAck,
  parseSocketTokenRequest,
  withFreshManifestToken,
  withFreshSegmentToken,
} from './socket-token';

describe('Socket.IO token protocol', () => {
  it('reads a namespaced getToken event with an acknowledgement id', () => {
    expect(
      parseSocketTokenRequest(
        '42/stream,17["getToken",{"requestType":"segment","variant":"1600","segIdx":2}]',
      ),
    ).toEqual({
      namespace: '/stream',
      ackId: 17,
      payload: { requestType: 'segment', variant: '1600', segIdx: 2 },
    });
  });

  it('encodes a default-namespace token request and reads its acknowledgement', () => {
    expect(
      encodeSocketTokenRequest('', 9001, {
        requestType: 'manifest',
        manifestUrl: '/video_init-2.mp4',
      }),
    ).toBe('429001["getToken",{"requestType":"manifest","manifestUrl":"/video_init-2.mp4"}]');
    expect(parseSocketTokenAck('439001[{"token":"fresh"}]')).toEqual({
      namespace: '',
      ackId: 9001,
      result: { token: 'fresh' },
    });
  });
});

describe('per-segment signing', () => {
  it('derives the token request fields from a media segment path', () => {
    expect(describeSegment('https://cdn.test/video/file.mkv_1600_0007-2.m4s')).toEqual({
      variant: '1600',
      segIdx: 7,
      track: 2,
      pathname: '/video/file.mkv_1600_0007-2.m4s',
    });
  });

  it('recognises a playlist request whether or not it already carries a token', () => {
    expect(isPlaylistUrl('https://cdn.test/index.m3u8?quality=1080&token=one')).toBe(true);
    expect(isPlaylistUrl('https://cdn.test/index.m3u8?quality=1080')).toBe(true);
    expect(isPlaylistUrl('https://cdn.test/playlist?requestType=manifest&token=one')).toBe(true);
    // A segment is signed through the segment path instead — including an init
    // segment the service happens to sign as requestType=manifest.
    expect(isPlaylistUrl('https://cdn.test/a.mkv_1600_0007-2.m4s?token=one')).toBe(false);
    expect(isPlaylistUrl('https://cdn.test/video_init-2.mp4?requestType=manifest&token=one')).toBe(
      false,
    );
    expect(isPlaylistUrl('nonsense')).toBe(false);
  });

  it('re-signs a playlist without turning it into a segment request', () => {
    expect(
      withFreshManifestToken(
        'https://cdn.test/index.m3u8?quality=1080&token=stale&sessionId=old&requestType=manifest',
        'fresh',
        'session',
      ),
    ).toBe(
      'https://cdn.test/index.m3u8?quality=1080&token=fresh&sessionId=session&requestType=manifest',
    );
  });

  it('replaces stale signing values with the fresh token and current path', () => {
    expect(
      withFreshSegmentToken(
        'https://cdn.test/video/0007.m4s?token=stale&segmentPath=%2Fold',
        'fresh',
        'session',
      ),
    ).toBe(
      'https://cdn.test/video/0007.m4s?token=fresh&segmentPath=%2Fvideo%2F0007.m4s&requestType=segment&sessionId=session',
    );
  });
});
