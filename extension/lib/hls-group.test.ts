import { describe, expect, it } from 'vitest';
import { childPlaylistUrls } from './hls-group';

describe('childPlaylistUrls', () => {
  it('groups quality, CDN, and companion-audio playlists beneath a master', () => {
    const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="us",NAME="English",DEFAULT=YES,URI="https://us.cdn.invalid/audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480,AUDIO="us"
https://us.cdn.invalid/video.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=1280x720,AUDIO="us"
https://eu.cdn.invalid/video.m3u8
`;

    expect(childPlaylistUrls(master, 'https://api.invalid/master.m3u8')).toEqual([
      'https://us.cdn.invalid/video.m3u8',
      'https://eu.cdn.invalid/video.m3u8',
      'https://us.cdn.invalid/audio.m3u8',
    ]);
  });

  it('does not group a standalone media playlist', () => {
    expect(
      childPlaylistUrls(
        '#EXTM3U\n#EXTINF:4,\nsegment.ts\n#EXT-X-ENDLIST',
        'https://cdn.invalid/media.m3u8',
      ),
    ).toEqual([]);
  });
});
