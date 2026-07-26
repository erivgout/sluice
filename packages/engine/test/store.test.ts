import { describe, expect, it } from 'vitest';
import { DownloadError, INIT_SEQUENCE, MemorySegmentStore, classifyStatus } from '../src/index';

const bytes = (n: number) => new Uint8Array(n);

describe('classifyStatus', () => {
  it('passes 2xx', () => {
    for (const status of [200, 204, 206, 299]) expect(classifyStatus(status)).toBeNull();
  });

  // PLAN §5.6: 401/403 mean the replayed request context was not enough, and
  // that will be just as true on the fourth attempt.
  it.each([401, 403])('marks %i fatal', (status) => {
    const error = classifyStatus(status);
    expect(error?.code).toBe('AUTH_REFUSED');
    expect(error?.retryable).toBe(false);
    expect(error?.status).toBe(status);
  });

  it.each([404, 410])('marks %i fatal', (status) => {
    const error = classifyStatus(status);
    expect(error?.code).toBe('SEGMENT_MISSING');
    expect(error?.retryable).toBe(false);
  });

  it.each([408, 429, 500, 502, 503, 504])('marks %i retryable', (status) => {
    expect(classifyStatus(status)?.retryable).toBe(true);
  });

  it('produces a message a user can act on', () => {
    expect(classifyStatus(403)?.message).toContain('cookies or headers');
    expect(classifyStatus(404)?.message).toContain('not on the server');
  });

  it('is a DownloadError, so the scheduler can read retryable off it', () => {
    expect(classifyStatus(500)).toBeInstanceOf(DownloadError);
  });
});

/**
 * The contract every `SegmentStore` must satisfy. `MemorySegmentStore` is what
 * runs here; `OpfsSegmentStore` implements the same interface but needs a real
 * browser, so it is exercised through the extension rather than in this suite.
 */
describe('SegmentStore contract', () => {
  it('writes and lists sequences in order', async () => {
    const store = new MemorySegmentStore();
    await store.write('j', 'video', 2, bytes(10));
    await store.write('j', 'video', 0, bytes(10));
    await store.write('j', 'video', 1, bytes(10));

    expect(await store.list('j', 'video')).toEqual([0, 1, 2]);
  });

  it('sorts the init segment first', async () => {
    const store = new MemorySegmentStore();
    await store.write('j', 'video', 0, bytes(1));
    await store.write('j', 'video', INIT_SEQUENCE, bytes(1));

    expect(await store.list('j', 'video')).toEqual([INIT_SEQUENCE, 0]);
  });

  it('keeps tracks and jobs separate', async () => {
    const store = new MemorySegmentStore();
    await store.write('j1', 'video', 0, bytes(1));
    await store.write('j1', 'audio', 0, bytes(1));
    await store.write('j2', 'video', 0, bytes(1));

    expect(await store.list('j1', 'video')).toEqual([0]);
    expect(await store.list('j1', 'audio')).toEqual([0]);
    expect((await store.jobs()).toSorted()).toEqual(['j1', 'j2']);
  });

  it('returns an empty list for anything unknown', async () => {
    const store = new MemorySegmentStore();
    expect(await store.list('nope', 'video')).toEqual([]);
    expect(await store.size('nope')).toBe(0);
    expect(await store.jobs()).toEqual([]);
  });

  it('sums bytes across every track of a job', async () => {
    const store = new MemorySegmentStore();
    await store.write('j', 'video', 0, bytes(100));
    await store.write('j', 'video', 1, bytes(50));
    await store.write('j', 'audio', 0, bytes(25));

    expect(await store.size('j')).toBe(175);
  });

  // M3 acceptance: "Cancel cleans up OPFS."
  it('removes a whole job, leaving others alone', async () => {
    const store = new MemorySegmentStore();
    await store.write('j1', 'video', 0, bytes(10));
    await store.write('j2', 'video', 0, bytes(10));

    await store.remove('j1');

    expect(await store.list('j1', 'video')).toEqual([]);
    expect(await store.size('j1')).toBe(0);
    expect(await store.jobs()).toEqual(['j2']);
  });

  it('removes a job that was never written without throwing', async () => {
    const store = new MemorySegmentStore();
    await expect(store.remove('never-existed')).resolves.toBeUndefined();
  });

  it('overwrites rather than duplicating on a repeat write', async () => {
    const store = new MemorySegmentStore();
    await store.write('j', 'video', 0, bytes(10));
    await store.write('j', 'video', 0, bytes(20));

    expect(await store.list('j', 'video')).toEqual([0]);
    expect(await store.size('j')).toBe(20);
  });
});
