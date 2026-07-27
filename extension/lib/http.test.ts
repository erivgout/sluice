import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWithRequestContext, setTransientCookieHeaderLookup } from './http';

afterEach(() => {
  setTransientCookieHeaderLookup(null);
  vi.unstubAllGlobals();
});

describe('fetchWithRequestContext', () => {
  it('temporarily replays Referer and Origin through an exact session rule', async () => {
    const updateSessionRules = vi.fn(async (_options: unknown) => undefined);
    vi.stubGlobal('browser', {
      declarativeNetRequest: {
        getSessionRules: vi.fn(async () => []),
        updateSessionRules,
      },
    });
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) => new Response('#EXTM3U'),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchWithRequestContext('https://cdn.example.invalid/stream/index.m3u8?token=abc', {
      referer: 'https://player.example.invalid/watch/1',
      origin: 'https://player.example.invalid',
      userAgent: 'Sluice Test Browser',
      extraHeaders: { Authorization: 'Bearer token' },
      cookieStoreId: null,
    });

    expect(updateSessionRules).toHaveBeenCalledTimes(2);
    expect(updateSessionRules.mock.calls[0]?.[0]).toMatchObject({
      addRules: [
        {
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              {
                header: 'referer',
                operation: 'set',
                value: 'https://player.example.invalid/watch/1',
              },
              {
                header: 'origin',
                operation: 'set',
                value: 'https://player.example.invalid',
              },
              {
                header: 'user-agent',
                operation: 'set',
                value: 'Sluice Test Browser',
              },
              {
                header: 'authorization',
                operation: 'set',
                value: 'Bearer token',
              },
            ],
          },
          condition: {
            resourceTypes: ['xmlhttprequest'],
            tabIds: [-1],
          },
        },
      ],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://cdn.example.invalid/stream/index.m3u8?token=abc',
      expect.objectContaining({
        credentials: 'include',
        redirect: 'follow',
      }),
    );
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers;
    expect(headers.get('authorization')).toBe('Bearer token');
    expect(updateSessionRules.mock.calls[1]?.[0]).toMatchObject({
      addRules: [],
      removeRuleIds: [expect.any(Number)],
    });
  });

  it('replays cookies from the original player partition without putting them in fetch', async () => {
    const updateSessionRules = vi.fn(async (_options: unknown) => undefined);
    const getAll = vi
      .fn()
      .mockResolvedValueOnce([{ name: 'ordinary', value: 'one' }])
      .mockResolvedValueOnce([{ name: 'partitioned', value: 'two' }]);
    vi.stubGlobal('browser', {
      cookies: { getAll },
      declarativeNetRequest: {
        getSessionRules: vi.fn(async () => []),
        updateSessionRules,
      },
    });
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) => new Response('#EXTM3U'),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchWithRequestContext('https://cdn.example.invalid/video/index.m3u8', {
      referer: 'https://watch.example.invalid/episode/2',
      origin: 'https://watch.example.invalid',
      userAgent: null,
      extraHeaders: {},
      cookieStoreId: '0',
      cookiePartitionKey: {
        topLevelSite: 'https://watch.example.invalid',
        hasCrossSiteAncestor: true,
      },
    });

    expect(getAll).toHaveBeenNthCalledWith(1, {
      url: 'https://cdn.example.invalid/video/index.m3u8',
      storeId: '0',
    });
    expect(getAll).toHaveBeenNthCalledWith(2, {
      url: 'https://cdn.example.invalid/video/index.m3u8',
      storeId: '0',
      partitionKey: {
        topLevelSite: 'https://watch.example.invalid',
        hasCrossSiteAncestor: true,
      },
    });
    expect(updateSessionRules.mock.calls[0]?.[0]).toMatchObject({
      addRules: [
        {
          action: {
            requestHeaders: expect.arrayContaining([
              {
                header: 'cookie',
                operation: 'set',
                value: 'partitioned=two; ordinary=one',
              },
            ]),
          },
        },
      ],
    });
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers;
    expect(headers.has('cookie')).toBe(false);
  });

  it('prefers an in-memory Cookie header observed on the successful player request', async () => {
    const updateSessionRules = vi.fn(async (_options: unknown) => undefined);
    const getAll = vi.fn(async () => [{ name: 'reconstructed', value: 'wrong' }]);
    vi.stubGlobal('browser', {
      cookies: { getAll },
      declarativeNetRequest: {
        getSessionRules: vi.fn(async () => []),
        updateSessionRules,
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))),
    );
    setTransientCookieHeaderLookup(() => 'cdn_session=exact');

    await fetchWithRequestContext('https://cdn.example.invalid/video/0001.m4s', {
      tabId: 7,
      frameId: 0,
      referer: 'https://watch.example.invalid/episode/2',
      origin: 'https://watch.example.invalid',
      userAgent: null,
      extraHeaders: {},
      cookieStoreId: '0',
    });

    expect(getAll).not.toHaveBeenCalled();
    expect(updateSessionRules.mock.calls[0]?.[0]).toMatchObject({
      addRules: [
        {
          action: {
            requestHeaders: expect.arrayContaining([
              {
                header: 'cookie',
                operation: 'set',
                value: 'cdn_session=exact',
              },
            ]),
          },
        },
      ],
    });
  });
});
