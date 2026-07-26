/**
 * Scheduler behaviour — PLAN §5.6, and the M3 acceptance criteria.
 *
 * Everything the scheduler depends on is injected, so none of this waits on a
 * real timer or a real network. `sleep` is recorded rather than performed, which
 * is what makes the backoff schedule assertable instead of merely slow.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_CONCURRENCY,
  DownloadError,
  DownloadScheduler,
  INIT_SEQUENCE,
  MAX_CONCURRENCY,
  MemorySegmentStore,
  clampConcurrency,
  createJob,
  totalSegments,
} from '../src/index';
import type { FetchSegment, Job, Progress, TrackPlan } from '../src/index';

const CONTEXT = {
  referer: 'https://example.invalid/watch',
  origin: 'https://example.invalid',
  userAgent: null,
  extraHeaders: {},
  cookieStoreId: null,
};

function track(trackId: string, count: number, withInit = false): TrackPlan {
  return {
    trackId,
    contentType: 'video',
    initSegment: withInit
      ? {
          url: `https://cdn.invalid/${trackId}/init.mp4`,
          byteRange: null,
          durationSec: null,
          sequence: -1,
        }
      : null,
    segments: Array.from({ length: count }, (_, index) => ({
      url: `https://cdn.invalid/${trackId}/seg-${index}.ts`,
      byteRange: null,
      durationSec: 4,
      sequence: index,
    })),
  };
}

function job(tracks: TrackPlan[], id = 'job-1'): Job {
  return createJob({
    id,
    title: 'Test',
    pageUrl: 'https://example.invalid/watch',
    requestContext: CONTEXT,
    createdAt: 0,
    tracks,
  });
}

/** A fetcher that returns deterministic bytes derived from the URL. */
const okFetch: FetchSegment = async ({ url }) => new Uint8Array(new TextEncoder().encode(url));

/** Records requested sleeps instead of performing them. */
function recordingSleep() {
  const slept: number[] = [];
  return {
    slept,
    sleep: async (ms: number) => {
      slept.push(ms);
    },
  };
}

describe('clampConcurrency', () => {
  it('defaults to 6 and clamps to 1..16', () => {
    expect(clampConcurrency(undefined)).toBe(DEFAULT_CONCURRENCY);
    expect(clampConcurrency(Number.NaN)).toBe(DEFAULT_CONCURRENCY);
    expect(clampConcurrency(0)).toBe(1);
    expect(clampConcurrency(-5)).toBe(1);
    expect(clampConcurrency(100)).toBe(MAX_CONCURRENCY);
    expect(clampConcurrency(8)).toBe(8);
    expect(clampConcurrency(3.7)).toBe(3);
  });
});

describe('happy path', () => {
  it('downloads every segment of every track', async () => {
    const store = new MemorySegmentStore();
    const plan = job([track('video', 5, true), track('audio', 5, true)]);

    const result = await new DownloadScheduler(store, okFetch).run(plan);

    expect(result.state).toBe('completed');
    expect(result.error).toBeNull();
    expect(await store.list('job-1', 'video')).toEqual([INIT_SEQUENCE, 0, 1, 2, 3, 4]);
    expect(await store.list('job-1', 'audio')).toEqual([INIT_SEQUENCE, 0, 1, 2, 3, 4]);
  });

  it('writes the bytes the fetcher returned, under the right sequence', async () => {
    const store = new MemorySegmentStore();
    await new DownloadScheduler(store, okFetch).run(job([track('video', 3)]));

    const stored = store.read('job-1', 'video', 1);
    expect(new TextDecoder().decode(stored)).toBe('https://cdn.invalid/video/seg-1.ts');
  });

  // M3 acceptance: "A 500-segment HLS stream downloads fully."
  it('downloads a 500-segment stream fully', async () => {
    const store = new MemorySegmentStore();
    const plan = job([track('video', 500, true)]);
    const seen: Progress[] = [];

    const result = await new DownloadScheduler(store, okFetch, {
      onProgress: (progress) => seen.push(progress),
    }).run(plan);

    expect(result.state).toBe('completed');
    expect(totalSegments(plan)).toBe(501);
    expect(await store.list('job-1', 'video')).toHaveLength(501);

    const last = seen.at(-1);
    expect(last?.completedSegments).toBe(501);
    expect(last?.totalSegments).toBe(501);
    expect(last?.fraction).toBe(1);
    expect(last?.bytesWritten).toBeGreaterThan(0);
  });

  it('never exceeds the configured concurrency', async () => {
    const store = new MemorySegmentStore();
    let inFlight = 0;
    let peak = 0;

    const fetchSegment: FetchSegment = async ({ url }) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight--;
      return new Uint8Array(new TextEncoder().encode(url));
    };

    await new DownloadScheduler(store, fetchSegment, { concurrency: 3 }).run(
      job([track('video', 50)]),
    );

    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });

  it('passes the request context and byte range to the fetcher', async () => {
    const store = new MemorySegmentStore();
    const fetchSegment = vi.fn<FetchSegment>(async () => new Uint8Array(10));

    const ranged: TrackPlan = {
      trackId: 'video',
      contentType: 'video',
      initSegment: null,
      segments: [
        {
          url: 'https://cdn.invalid/stream.ts',
          byteRange: { offset: 100, length: 10 },
          durationSec: 4,
          sequence: 0,
        },
      ],
    };

    await new DownloadScheduler(store, fetchSegment).run(job([ranged]));

    expect(fetchSegment).toHaveBeenCalledTimes(1);
    expect(fetchSegment.mock.calls[0]?.[0]).toMatchObject({
      url: 'https://cdn.invalid/stream.ts',
      byteRange: { offset: 100, length: 10 },
      context: CONTEXT,
    });
  });
});

describe('retry and backoff', () => {
  it('retries a transient failure and succeeds', async () => {
    const store = new MemorySegmentStore();
    const { slept, sleep } = recordingSleep();
    let attempts = 0;

    const fetchSegment: FetchSegment = async ({ url }) => {
      attempts++;
      if (attempts < 3) throw new Error('socket hang up');
      return new Uint8Array(new TextEncoder().encode(url));
    };

    const result = await new DownloadScheduler(store, fetchSegment, {
      sleep,
      random: () => 1,
    }).run(job([track('video', 1)]));

    expect(result.state).toBe('completed');
    expect(attempts).toBe(3);
    // base * 2^(n-1), with the jitter factor pinned to 1.
    expect(slept).toEqual([DEFAULT_BACKOFF_BASE_MS, DEFAULT_BACKOFF_BASE_MS * 2]);
  });

  it('gives up after the configured number of attempts', async () => {
    const store = new MemorySegmentStore();
    const { slept, sleep } = recordingSleep();
    let attempts = 0;

    const result = await new DownloadScheduler(
      store,
      async () => {
        attempts++;
        throw new Error('network down');
      },
      { sleep, random: () => 1, maxAttempts: 4 },
    ).run(job([track('video', 1)]));

    expect(attempts).toBe(4);
    expect(slept).toHaveLength(3);
    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('RETRIES_EXHAUSTED');
  });

  // Full jitter: the delay is a random fraction of the exponential ceiling, so a
  // wave of simultaneous failures does not retry in lockstep.
  it('scales the backoff by the injected jitter factor', async () => {
    const store = new MemorySegmentStore();
    const { slept, sleep } = recordingSleep();

    await new DownloadScheduler(
      store,
      async () => {
        throw new Error('nope');
      },
      { sleep, random: () => 0.5, maxAttempts: 4, backoffBaseMs: 1000 },
    ).run(job([track('video', 1)]));

    expect(slept).toEqual([500, 1000, 2000]);
  });

  // PLAN §5.6: "Treat 403/401 as fatal-for-this-item — don't burn retries."
  it.each([401, 403])('does not retry HTTP %i', async (status) => {
    const store = new MemorySegmentStore();
    const { slept, sleep } = recordingSleep();
    let attempts = 0;

    const result = await new DownloadScheduler(
      store,
      async () => {
        attempts++;
        throw new DownloadError('AUTH_REFUSED', `HTTP ${status}`, { retryable: false, status });
      },
      { sleep, concurrency: 1 },
    ).run(job([track('video', 10)]));

    expect(attempts).toBe(1);
    expect(slept).toEqual([]);
    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('AUTH_REFUSED');
  });

  /**
   * With concurrency N, N requests are already in flight when the first refusal
   * comes back, so N attempts is the floor — the guarantee is that none of them
   * is a *retry*, and that the queue stops rather than working through all 500
   * segments against a server that is refusing every one.
   */
  it('stops the whole queue on a fatal failure instead of draining it', async () => {
    const store = new MemorySegmentStore();
    const { slept, sleep } = recordingSleep();
    let attempts = 0;

    const result = await new DownloadScheduler(
      store,
      async () => {
        attempts++;
        throw new DownloadError('AUTH_REFUSED', 'HTTP 403', { retryable: false, status: 403 });
      },
      { sleep, concurrency: 6 },
    ).run(job([track('video', 500)]));

    expect(attempts).toBeLessThanOrEqual(DEFAULT_CONCURRENCY);
    expect(slept).toEqual([]);
    expect(result.error?.code).toBe('AUTH_REFUSED');
  });

  it('records which track and segment failed', async () => {
    const store = new MemorySegmentStore();

    const result = await new DownloadScheduler(
      store,
      async ({ url }) => {
        if (url.endsWith('seg-2.ts')) {
          throw new DownloadError('SEGMENT_MISSING', 'gone', { retryable: false, status: 404 });
        }
        return new Uint8Array(1);
      },
      { concurrency: 1 },
    ).run(job([track('video', 5)]));

    expect(result.state).toBe('failed');
    expect(result.error).toMatchObject({ code: 'SEGMENT_MISSING', trackId: 'video', sequence: 2 });
  });

  // A server that ignores Range sends the whole file. Writing that as a segment
  // would corrupt the output without any error surfacing.
  it('refuses a range response of the wrong length, without retrying', async () => {
    const store = new MemorySegmentStore();
    const { slept, sleep } = recordingSleep();

    const ranged: TrackPlan = {
      trackId: 'video',
      contentType: 'video',
      initSegment: null,
      segments: [
        {
          url: 'https://cdn.invalid/stream.ts',
          byteRange: { offset: 0, length: 100 },
          durationSec: 4,
          sequence: 0,
        },
      ],
    };

    const result = await new DownloadScheduler(store, async () => new Uint8Array(5_000_000), {
      sleep,
    }).run(job([ranged]));

    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('RANGE_MISMATCH');
    expect(slept).toEqual([]);
    expect(await store.list('job-1', 'video')).toEqual([]);
  });

  it('does not retry a storage failure', async () => {
    const store = new MemorySegmentStore();
    vi.spyOn(store, 'write').mockRejectedValue(new Error('quota exceeded'));
    const { slept, sleep } = recordingSleep();

    const result = await new DownloadScheduler(store, okFetch, { sleep }).run(
      job([track('video', 3)]),
    );

    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('STORAGE_FAILED');
    expect(slept).toEqual([]);
  });
});

// M3 acceptance: "Killing the service worker mid-download and reopening the
// popup resumes rather than restarts."
describe('resume', () => {
  it('skips segments already on disk', async () => {
    const store = new MemorySegmentStore();
    const plan = job([track('video', 10)]);

    // First run dies after 4 segments, exactly as a worker eviction would.
    let served = 0;
    const flaky: FetchSegment = async ({ url }) => {
      if (served++ >= 4) throw new DownloadError('STORAGE_FAILED', 'evicted', { retryable: false });
      return new Uint8Array(new TextEncoder().encode(url));
    };
    const first = await new DownloadScheduler(store, flaky, { concurrency: 1 }).run(plan);
    expect(first.state).toBe('failed');
    expect(await store.list('job-1', 'video')).toHaveLength(4);

    // Second run against the same store re-fetches only what is missing.
    const requested: string[] = [];
    const second = await new DownloadScheduler(
      store,
      async ({ url }) => {
        requested.push(url);
        return new Uint8Array(new TextEncoder().encode(url));
      },
      { concurrency: 1 },
    ).run({ ...plan, state: 'queued' });

    expect(second.state).toBe('completed');
    expect(requested).toHaveLength(6);
    expect(await store.list('job-1', 'video')).toHaveLength(10);
  });

  it('reports resumed progress from the store, not from zero', async () => {
    const store = new MemorySegmentStore();
    const plan = job([track('video', 10)]);
    for (const sequence of [0, 1, 2, 3, 4]) {
      await store.write('job-1', 'video', sequence, new Uint8Array(100));
    }

    const seen: Progress[] = [];
    await new DownloadScheduler(store, okFetch, {
      onProgress: (progress) => seen.push(progress),
    }).run(plan);

    // The very first report already reflects what was on disk.
    expect(seen[0]?.completedSegments).toBe(5);
    expect(seen[0]?.fraction).toBe(0.5);
    expect(seen.at(-1)?.completedSegments).toBe(10);
  });

  it('completes immediately when everything is already stored', async () => {
    const store = new MemorySegmentStore();
    const plan = job([track('video', 3)]);
    for (const sequence of [0, 1, 2]) {
      await store.write('job-1', 'video', sequence, new Uint8Array(10));
    }

    const fetchSegment = vi.fn<FetchSegment>(async () => new Uint8Array(0));
    const result = await new DownloadScheduler(store, fetchSegment).run(plan);

    expect(result.state).toBe('completed');
    expect(fetchSegment).not.toHaveBeenCalled();
  });

  it('refuses to re-run a job that already finished', async () => {
    const store = new MemorySegmentStore();
    const fetchSegment = vi.fn<FetchSegment>(async () => new Uint8Array(0));
    const done: Job = { ...job([track('video', 3)]), state: 'completed' };

    expect(await new DownloadScheduler(store, fetchSegment).run(done)).toBe(done);
    expect(fetchSegment).not.toHaveBeenCalled();
  });
});

describe('cancel', () => {
  it('stops in flight and reports cancelled', async () => {
    const store = new MemorySegmentStore();
    const scheduler = new DownloadScheduler(
      store,
      async ({ url, signal }) => {
        if (url.endsWith('seg-3.ts')) scheduler.cancel();
        if (signal.aborted) throw new Error('aborted');
        return new Uint8Array(10);
      },
      { concurrency: 1 },
    );

    const result = await scheduler.run(job([track('video', 100)]));

    expect(result.state).toBe('cancelled');
    expect(result.error?.code).toBe('CANCELLED');
    // It stopped early rather than working through all 100.
    expect((await store.list('job-1', 'video')).length).toBeLessThan(100);
  });

  it('leaves staged segments in place so the job can be resumed', async () => {
    const store = new MemorySegmentStore();
    const scheduler = new DownloadScheduler(
      store,
      async ({ url }) => {
        if (url.endsWith('seg-5.ts')) scheduler.cancel();
        return new Uint8Array(10);
      },
      { concurrency: 1 },
    );

    await scheduler.run(job([track('video', 20)]));

    // Cancelling is not deleting; cleanup is the caller's decision.
    expect((await store.list('job-1', 'video')).length).toBeGreaterThan(0);
  });
});

describe('persistence', () => {
  it('persists on every state change and every N segments', async () => {
    const store = new MemorySegmentStore();
    const saved: Job[] = [];

    await new DownloadScheduler(store, okFetch, {
      persistEvery: 10,
      onPersist: (value) => {
        saved.push(value);
      },
    }).run(job([track('video', 45)]));

    // running + 4 checkpoints + completed
    expect(saved[0]?.state).toBe('running');
    expect(saved.at(-1)?.state).toBe('completed');
    expect(saved.length).toBeGreaterThanOrEqual(6);
  });

  it('persists a plain-JSON job, so an evicted worker can rehydrate it', async () => {
    const store = new MemorySegmentStore();
    let saved: Job | null = null;

    await new DownloadScheduler(store, okFetch, {
      onPersist: (value) => {
        saved = value;
      },
    }).run(job([track('video', 2, true)]));

    const roundTripped = JSON.parse(JSON.stringify(saved)) as Job;
    expect(roundTripped).toEqual(saved);
    expect(roundTripped.tracks[0]?.segments).toHaveLength(2);
  });
});

describe('createJob', () => {
  it('rejects a job with no tracks', () => {
    expect(() => job([])).toThrow(/at least one track/);
  });

  // Track ids are directory names; a collision would interleave two streams.
  it('rejects duplicate track ids', () => {
    expect(() => job([track('video', 1), track('video', 1)])).toThrow(/unique/);
  });

  it('counts init segments in the total', () => {
    expect(totalSegments(job([track('a', 3, true), track('b', 2, false)]))).toBe(6);
  });
});
