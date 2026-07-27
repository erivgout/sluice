// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Segment staging — PLAN §5.6.
 *
 * Segments land on disk as they arrive rather than accumulating in memory, so a
 * multi-gigabyte download does not OOM the extension. Just as importantly, the
 * store is **the source of truth for progress**: on resume we ask it what is
 * already there rather than trusting a separately-persisted counter. If the two
 * ever disagree, the bytes on disk win, and a job self-heals instead of either
 * re-downloading everything or skipping a segment it never actually wrote.
 *
 * Layout: `jobs/{jobId}/{trackId}/{sequence}.bin`, with the init segment at
 * sequence -1 stored as `init.bin`.
 */

/** Sequence number reserved for a track's initialisation segment. */
export const INIT_SEQUENCE = -1;

/**
 * Segment payloads. Constrained to an `ArrayBuffer` (rather than the wider
 * `ArrayBufferLike`) because a `SharedArrayBuffer` view cannot be handed to the
 * OPFS writer — and bytes read off a network response never are one.
 */
export type SegmentBytes = Uint8Array<ArrayBuffer>;

export interface SegmentStore {
  /** Writes one segment. Must be atomic enough that a partial write is not reported as present. */
  write(jobId: string, trackId: string, sequence: number, data: SegmentBytes): Promise<void>;
  /** Sequence numbers already stored for a track. */
  list(jobId: string, trackId: string): Promise<number[]>;
  /** Total bytes stored for a job. */
  size(jobId: string): Promise<number>;
  /** Deletes everything for a job. Must succeed even if the job was never written. */
  remove(jobId: string): Promise<void>;
  /** Job ids with anything stored. Used to find orphans after a restart. */
  jobs(): Promise<string[]>;
  /**
   * A track's payloads in playback order, init segment first.
   *
   * Returns `BlobPart`s rather than bytes so the OPFS implementation can hand
   * back `File` handles: passing those to `new Blob([...])` keeps the data
   * disk-backed, where reading every segment into memory first would defeat the
   * entire point of staging a multi-gigabyte download on disk.
   */
  parts(jobId: string, trackId: string): Promise<BlobPart[]>;
}

function fileName(sequence: number): string {
  return sequence === INIT_SEQUENCE ? 'init.bin' : `${sequence}.bin`;
}

function sequenceOf(name: string): number | null {
  if (name === 'init.bin') return INIT_SEQUENCE;
  const match = /^(\d+)\.bin$/.exec(name);
  if (!match) return null;
  const value = Number.parseInt(match[1] ?? '', 10);
  return Number.isFinite(value) ? value : null;
}

/**
 * OPFS-backed store. Every `navigator` reference is inside a method so this
 * module can be imported in Node (where OPFS does not exist) without blowing up
 * — the tests exercise the contract through `MemorySegmentStore`.
 */
export class OpfsSegmentStore implements SegmentStore {
  readonly #root: string;

  constructor(root = 'jobs') {
    this.#root = root;
  }

  static isAvailable(): boolean {
    return (
      typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function'
    );
  }

  async #directory(
    path: readonly string[],
    { create }: { create: boolean },
  ): Promise<FileSystemDirectoryHandle | null> {
    let handle = await navigator.storage.getDirectory();
    for (const part of [this.#root, ...path]) {
      try {
        handle = await handle.getDirectoryHandle(part, { create });
      } catch {
        return null;
      }
    }
    return handle;
  }

  async write(jobId: string, trackId: string, sequence: number, data: SegmentBytes): Promise<void> {
    const directory = await this.#directory([jobId, trackId], { create: true });
    if (!directory) throw new Error(`Could not open storage for job ${jobId}`);

    // Write to a temporary name and rename on completion, so an interrupted
    // write never leaves a short file that `list` would report as done.
    const temporary = `${fileName(sequence)}.part`;
    const handle = await directory.getFileHandle(temporary, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(data);
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => undefined);
      throw error;
    }

    await directory.removeEntry(fileName(sequence)).catch(() => undefined);
    // `move` is the OPFS rename; where it is unavailable, fall back to a copy.
    const movable = handle as FileSystemFileHandle & { move?: (name: string) => Promise<void> };
    if (typeof movable.move === 'function') {
      await movable.move(fileName(sequence));
      return;
    }

    const final = await directory.getFileHandle(fileName(sequence), { create: true });
    const target = await final.createWritable();
    await target.write(await (await handle.getFile()).arrayBuffer());
    await target.close();
    await directory.removeEntry(temporary).catch(() => undefined);
  }

  async list(jobId: string, trackId: string): Promise<number[]> {
    const directory = await this.#directory([jobId, trackId], { create: false });
    if (!directory) return [];

    const sequences: number[] = [];
    for await (const name of directory.keys()) {
      const sequence = sequenceOf(name);
      if (sequence !== null) sequences.push(sequence);
    }
    return sequences.toSorted((a, b) => a - b);
  }

  async size(jobId: string): Promise<number> {
    const job = await this.#directory([jobId], { create: false });
    if (!job) return 0;

    let total = 0;
    for await (const [, track] of job.entries()) {
      if (track.kind !== 'directory') continue;
      for await (const [name, entry] of track.entries()) {
        if (entry.kind !== 'file' || sequenceOf(name) === null) continue;
        total += (await entry.getFile()).size;
      }
    }
    return total;
  }

  async remove(jobId: string): Promise<void> {
    const root = await this.#directory([], { create: false });
    await root?.removeEntry(jobId, { recursive: true }).catch(() => undefined);
  }

  async jobs(): Promise<string[]> {
    const root = await this.#directory([], { create: false });
    if (!root) return [];

    const ids: string[] = [];
    for await (const [name, entry] of root.entries()) {
      if (entry.kind === 'directory') ids.push(name);
    }
    return ids;
  }

  async parts(jobId: string, trackId: string): Promise<BlobPart[]> {
    const directory = await this.#directory([jobId, trackId], { create: false });
    if (!directory) return [];

    const sequences = await this.list(jobId, trackId);
    const parts: BlobPart[] = [];
    for (const sequence of sequences) {
      const handle = await directory.getFileHandle(fileName(sequence));
      // A File is a Blob: this stays a disk-backed reference, not a copy.
      parts.push(await handle.getFile());
    }
    return parts;
  }
}

/**
 * In-memory store. Used by the engine's tests, and as a fallback where OPFS is
 * unavailable — it works, it just cannot hold a large download.
 */
export class MemorySegmentStore implements SegmentStore {
  /** jobId -> trackId -> sequence -> bytes */
  readonly #data = new Map<string, Map<string, Map<number, SegmentBytes>>>();

  async write(jobId: string, trackId: string, sequence: number, data: SegmentBytes): Promise<void> {
    let job = this.#data.get(jobId);
    if (!job) {
      job = new Map();
      this.#data.set(jobId, job);
    }
    let track = job.get(trackId);
    if (!track) {
      track = new Map();
      job.set(trackId, track);
    }
    track.set(sequence, data);
  }

  async list(jobId: string, trackId: string): Promise<number[]> {
    const track = this.#data.get(jobId)?.get(trackId);
    return track ? [...track.keys()].toSorted((a, b) => a - b) : [];
  }

  async size(jobId: string): Promise<number> {
    let total = 0;
    for (const track of this.#data.get(jobId)?.values() ?? []) {
      for (const data of track.values()) total += data.byteLength;
    }
    return total;
  }

  async remove(jobId: string): Promise<void> {
    this.#data.delete(jobId);
  }

  async jobs(): Promise<string[]> {
    return [...this.#data.keys()];
  }

  async parts(jobId: string, trackId: string): Promise<BlobPart[]> {
    const track = this.#data.get(jobId)?.get(trackId);
    if (!track) return [];
    return [...track.keys()]
      .toSorted((a, b) => a - b)
      .map((sequence) => track.get(sequence)!)
      .filter((data): data is SegmentBytes => data !== undefined);
  }

  /** Test helper: the bytes stored for one segment. */
  read(jobId: string, trackId: string, sequence: number): SegmentBytes | undefined {
    return this.#data.get(jobId)?.get(trackId)?.get(sequence);
  }
}
