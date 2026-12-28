import {
  promises as fs,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync, gzip } from 'node:zlib';
import { LRUCache } from 'lru-cache';
import type { GQLBlock } from '~/graphql/generated/sdk-provider';
import { BlockNotFound, MAX_BLOCK_BYTES } from '../s3/S3BlockSource';
import { Gate, OverloadedError } from '../util/Gate';
import type { DecodePool } from './DecodeWorkerPool';

const gzipAsync = promisify(gzip);

// `json` and `gz` are present when a worker already serialised the block.
type Loaded = { block: GQLBlock; json?: string; gz?: Buffer };

type Opts = {
  source?: { fetchRaw(height: number): Promise<Uint8Array> };
  decode?: (bytes: Uint8Array) => GQLBlock;
  pool?: DecodePool;
  loader?: (height: number) => Promise<GQLBlock | null>;
  normalize?: (block: GQLBlock) => GQLBlock;
  /**
   * Consulted only when `source` says the height is not there (BlockNotFound),
   * so a block the archive has not published yet -- the tip, most often, where
   * the recorder is still uploading -- is fetched from the live node instead
   * of becoming a gap that stops the index advancing. A read that fails for
   * any other reason still throws: a broken archive should surface as itself,
   * not as a silent switch to another source.
   */
  fallback?: (height: number) => Promise<GQLBlock | null>;
  dataDir: string;
  memoryBytes: number;
  diskBytes: number;
  concurrency: number;
  /** Returning false keeps the block out of the disk cache, so it is offered again. */
  onDecoded?: (block: GQLBlock) => unknown;
  // Heights disk eviction must never remove even when they're the oldest
  // tracked entries (e.g. blocks referenced by hot accounts/txs); recomputed
  // by the caller on its own schedule, not cached here. A fully (or mostly)
  // pinned cache can therefore sit above `diskBytes` by up to the pinned
  // set's total size -- eviction skips those heights rather than deleting them.
  pinned?: () => Set<number>;
  /**
   * How long one load may hold its inflight slot before it is abandoned.
   * Default 30s; a test can lower it.
   */
  loadTimeoutMs?: number;
  /** User loads allowed to wait for a slot before new ones are refused. */
  maxQueuedLoads?: number;
};

/**
 * Who a load is for. Each lane has its own slots, so requests paging through
 * old blocks cannot starve the tip tracker and backfill.
 */
export type Lane = 'user' | 'system';

// A load that never settles used to keep its `inflight` entry forever, so
// every later request for that height was handed the same dead promise and
// the indexer could never make progress past it -- a retry asked for the same
// heights and hung identically. Bounding the slot turns "never settles" into
// "absent", which the callers already handle.
const DEFAULT_LOAD_TIMEOUT_MS = 30_000;

// `concurrency` bounds one range; this lets two users load a page at once.
const USER_SLOTS_FACTOR = 2;
const MAX_QUEUED_USER_LOADS = 400;
const MAX_USER_LOAD_WAIT_MS = 10_000;

// An abandoned load keeps its slot while it is still running, or retries would
// pile new work on a source that is already slow. This is the backstop for one
// that never settles at all.
const SLOT_HARD_LIMIT_FACTOR = 4;

// Signature patches waiting to be written. Past this they are dropped: the
// signature is fetched again the next time the block is viewed.
const MAX_PENDING_PATCHES = 200;

const STAT_BATCH = 64;

// A decoded GQLBlock's real V8 heap footprint (nested objects/arrays/strings
// for every tx, input, output, receipt) runs well above its
// JSON.stringify() byte length -- measured empirically at ~2.25x via
// scripts/measure-heap-multiplier.ts against real mainnet blocks fetched with
// `pnpm --filter api-lite fixture <height>` (200 held copies each,
// process.memoryUsage().heapUsed delta with --expose-gc). Rounded up to 2.5x
// for headroom. Without this, the LRU's `memoryBytes` budget bounds only the
// serialized size, not the real heap it costs to hold those objects, so a
// "128 MB" cache can retain several times that in actual heap -- this is
// what pushed the container over its --max-old-space-size during backfill
// (see docker/vps/Dockerfile.api-lite's comment for the full memory math).
const HEAP_BYTES_MULTIPLIER = 2.5;
const heapSize = (rawBytes: number) =>
  Math.max(1, Math.round(rawBytes * HEAP_BYTES_MULTIPLIER));

// How often evictOverflow's "skipped N pinned height(s)" line may log. A
// pinned-heavy cache during heavy backfill calls writeDisk (and therefore
// evictOverflow) many times a second; without a rate limit each of those
// calls logs, flooding stdout for no added information (the pinned set
// barely changes between calls -- see PINNED_RECOMPUTE_INTERVAL_MS in
// main.ts, which only recomputes it once a minute).
const PINNED_SKIP_LOG_INTERVAL_MS = 60_000;

// The archive can be missing a run of heights -- a bucket that lags, or one
// misconfigured so that nothing is ever found, in which case every read falls
// back. A line per height drowns the service log, so fallbacks are summarised
// at most this often.
const FALLBACK_LOG_INTERVAL_MS = 60_000;

export class BlockStore {
  private readonly memory: LRUCache<number, GQLBlock>;
  private readonly memorySizes = new Map<number, number>();
  private readonly inflight: Record<
    Lane,
    Map<number, Promise<GQLBlock | null>>
  > = { user: new Map(), system: new Map() };
  private readonly gates: Record<Lane, Gate>;
  private readonly pendingPatches = new Set<number>();
  private patching = false;
  private tmpSeq = 0;
  private readonly blocksDir: string;
  // Insertion-ordered: oldest write is always first. Kept in sync with disk by
  // writeDisk (add/update) and evictOverflow/evictDisk (remove), so eviction
  // never needs to re-stat the directory on the hot path.
  private readonly diskSizes = new Map<number, number>();
  private diskBytesTotal = 0;
  private lastPinnedSkipLogAt = 0;
  private lastFallbackLogAt = 0;
  private fallbacksSinceLog = 0;

  constructor(readonly opts: Opts) {
    this.memory = new LRUCache<number, GQLBlock>({
      maxSize: opts.memoryBytes,
      // remember() records the serialized byte length in memorySizes before
      // every memory.set; sizeOf() reads that raw value, the LRU gets the
      // heap-adjusted one.
      sizeCalculation: (_b, key) => {
        return heapSize(Math.max(1, this.memorySizes.get(key) ?? 1));
      },
      dispose: (_v, key) => {
        this.memorySizes.delete(key);
      },
    });
    this.gates = {
      user: new Gate({
        name: 'block loads',
        limit: opts.concurrency * USER_SLOTS_FACTOR,
        maxQueue: opts.maxQueuedLoads ?? MAX_QUEUED_USER_LOADS,
        maxWaitMs: MAX_USER_LOAD_WAIT_MS,
      }),
      system: new Gate({ name: 'system loads', limit: opts.concurrency }),
    };
    this.blocksDir = join(opts.dataDir, 'blocks');
    mkdirSync(this.blocksDir, { recursive: true });
    this.scanDiskBytesSync();
  }

  // Synchronous on-disk scan run once at construction so the running byte
  // total starts accurate for whatever the volume already holds (e.g. after
  // a restart). Only `<digits>.json` and `<digits>.json.gz` files count;
  // `.tmp` files from an interrupted write are deleted. A height can briefly
  // have both extensions on disk (a crash between writeDisk's rename and its
  // legacy unlink), so entries are grouped by height with sizes summed;
  // mtime is the max of the group so a just-rewritten height still sorts as
  // recent even though its stale legacy file is older.
  private scanDiskBytesSync(): void {
    let names: string[];
    try {
      names = readdirSync(this.blocksDir);
    } catch {
      return;
    }
    const groups = new Map<number, { size: number; mtime: number }>();
    for (const n of names) {
      if (n.endsWith('.tmp')) {
        rmSync(join(this.blocksDir, n), { force: true });
        continue;
      }
      const m = /^(\d+)\.json(\.gz)?$/.exec(n);
      if (!m) continue;
      try {
        const st = statSync(join(this.blocksDir, n));
        const height = Number(m[1]);
        const g = groups.get(height);
        if (g) {
          g.size += st.size;
          g.mtime = Math.max(g.mtime, st.mtimeMs);
        } else {
          groups.set(height, { size: st.size, mtime: st.mtimeMs });
        }
      } catch {
        /* removed between readdir and stat */
      }
    }
    const entries = [...groups.entries()]
      .map(([height, g]) => ({ height, ...g }))
      .sort((a, b) => a.mtime - b.mtime);
    for (const e of entries) {
      this.diskSizes.set(e.height, e.size);
      this.diskBytesTotal += e.size;
    }
  }

  /** Byte size of the cached in-memory copy of `height`, if any (backs analytics' size reporting). */
  sizeOf(height: number): number | undefined {
    return this.memorySizes.get(height);
  }

  cached(): GQLBlock[] {
    return [...this.memory.values()].sort(
      (a, b) => Number(b.height) - Number(a.height),
    );
  }

  has(height: number): boolean {
    return this.memory.has(height);
  }

  async get(height: number, lane: Lane = 'user'): Promise<GQLBlock | null> {
    const hit = this.memory.get(height);
    if (hit) return hit;
    const inflight = this.inflight[lane];
    const pending = inflight.get(height);
    if (pending) return pending;
    const p = this.loadWithSlot(height, lane).finally(() => {
      // Only clear our own slot: a load that outlived its timeout and settles
      // late must not evict the fresh load a later caller has started.
      if (inflight.get(height) === p) inflight.delete(height);
    });
    inflight.set(height, p);
    return p;
  }

  private async loadWithSlot(
    height: number,
    lane: Lane,
  ): Promise<GQLBlock | null> {
    const release = await this.gates[lane].acquire();
    // The other lane may have loaded it while this one waited.
    const hit = this.memory.get(height);
    if (hit) {
      release();
      return hit;
    }
    // The clock starts here, not when the load was queued.
    const timeoutMs = this.opts.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;
    const hardLimit = setTimeout(release, timeoutMs * SLOT_HARD_LIMIT_FACTOR);
    hardLimit.unref();
    const load = this.load(height).finally(() => {
      clearTimeout(hardLimit);
      release();
    });
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      load,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          console.error(
            `BlockStore: load of height ${height} exceeded ${timeoutMs}ms, abandoning it so a later request starts a fresh load`,
          );
          resolve(null);
        }, timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /** Throws OverloadedError when refused; any other failure becomes null. */
  async getRange(
    from: number,
    to: number,
    lane: Lane = 'user',
  ): Promise<(GQLBlock | null)[]> {
    const heights: number[] = [];
    for (let h = from; h <= to; h++) heights.push(h);
    const out: (GQLBlock | null)[] = new Array(heights.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < heights.length) {
        const i = next++;
        try {
          out[i] = await this.get(heights[i], lane);
        } catch (e) {
          if (e instanceof OverloadedError) {
            // The caller is refused, so the other workers stop here too.
            next = heights.length;
            throw e;
          }
          const err = e as Partial<Error> & { cause?: { code?: unknown } };
          const name = err.name ?? 'Error';
          const message = err.message ?? String(e);
          const causeCode =
            typeof err.cause?.code === 'string'
              ? ` (cause.code=${err.cause.code})`
              : '';
          const line = `BlockStore.getRange: height ${heights[i]} failed, storing null: ${name}: ${message}${causeCode}`;
          if (process.env.LOG_S3 === '1') console.error(line, e);
          else console.error(line);
          out[i] = null;
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(this.opts.concurrency, heights.length) },
        worker,
      ),
    );
    return out;
  }

  patchConsensus(height: number, signature: string): void {
    const block = this.memory.get(height);
    if (!block) return;
    (
      block as unknown as {
        consensus: { __typename: string; signature: string };
      }
    ).consensus = {
      __typename: 'PoAConsensus',
      signature,
    };
    if (this.pendingPatches.size >= MAX_PENDING_PATCHES) return;
    this.pendingPatches.add(height);
    if (!this.patching) void this.flushPatches();
  }

  // One rewrite at a time: each one serialises a whole block on the main
  // thread, and a page of old blocks asks for up to 50 of them at once.
  private async flushPatches(): Promise<void> {
    this.patching = true;
    try {
      for (const height of this.pendingPatches) {
        this.pendingPatches.delete(height);
        const block = this.memory.get(height);
        if (!block) continue;
        try {
          await this.writeDisk(height, JSON.stringify(block));
        } catch (e) {
          console.error('BlockStore.patchConsensus: writeDisk failed', e);
        }
      }
    } finally {
      this.patching = false;
    }
  }

  // Backstop: reconciles the tracked entries with what's actually on disk (in
  // case anything drifted) before evicting. Only files this store is not
  // already tracking are stat'ed, a few at a time: a cache full of small old
  // blocks holds a very large number of files, and stat'ing all of them at
  // once took seconds of main-thread time and hundreds of MB.
  async evictDisk(): Promise<number> {
    const trackedBefore = [...this.diskSizes.keys()];
    const untracked: string[] = [];
    const onDisk = new Set<number>();
    for await (const { name } of await fs.opendir(this.blocksDir, {
      bufferSize: 1024,
    })) {
      const m = /^(\d+)\.json(\.gz)?$/.exec(name);
      if (!m) continue;
      const height = Number(m[1]);
      onDisk.add(height);
      if (!this.diskSizes.has(height)) untracked.push(name);
    }
    for (const height of trackedBefore) {
      const size = this.diskSizes.get(height);
      if (size == null || onDisk.has(height)) continue;
      // Written since the listing passed it, or really gone.
      if (await this.onDisk(height)) continue;
      if (this.diskSizes.delete(height)) this.diskBytesTotal -= size;
    }
    const found = new Map<number, number>();
    for (let i = 0; i < untracked.length; i += STAT_BATCH) {
      await Promise.all(
        untracked.slice(i, i + STAT_BATCH).map(async (name) => {
          try {
            const { size } = await fs.stat(join(this.blocksDir, name));
            const height = Number.parseInt(name, 10);
            found.set(height, (found.get(height) ?? 0) + size);
          } catch {
            /* removed since the listing */
          }
        }),
      );
    }
    // Files from outside this store have no place in its write order, so they
    // are appended rather than rebuilding the order around them.
    for (const [height, size] of found) {
      if (this.diskSizes.has(height)) continue;
      this.diskSizes.set(height, size);
      this.diskBytesTotal += size;
    }
    const before = this.diskSizes.size;
    await this.evictOverflow();
    return before - this.diskSizes.size;
  }

  private async onDisk(height: number): Promise<boolean> {
    for (const path of [this.gzPath(height), this.legacyPath(height)]) {
      try {
        await fs.access(path);
        return true;
      } catch {
        /* try the next name */
      }
    }
    return false;
  }

  // Evicts the oldest tracked disk entries (insertion order in `diskSizes`)
  // until the running total is back under `diskBytes`. Never evicts down to
  // zero entries, so a single block larger than `diskBytes` is still kept.
  // Heights in `opts.pinned()` are skipped in place (eviction moves on to the
  // next-oldest unpinned entry) rather than being counted toward the floor.
  private async evictOverflow(): Promise<void> {
    const pinned = this.opts.pinned?.();
    let skipped = 0;
    // Deleting the current key mid-iteration is safe: Map's iterator still
    // visits every not-yet-seen key in insertion order.
    for (const [height, size] of this.diskSizes) {
      if (
        this.diskBytesTotal <= this.opts.diskBytes ||
        this.diskSizes.size <= 1
      )
        break;
      if (pinned?.has(height)) {
        skipped += 1;
        continue;
      }
      this.diskSizes.delete(height);
      this.diskBytesTotal -= size;
      try {
        await fs.unlink(this.gzPath(height));
      } catch {
        /* already gone */
      }
      try {
        await fs.unlink(this.legacyPath(height));
      } catch {
        /* already gone */
      }
    }
    if (skipped > 0) {
      const now = Date.now();
      if (now - this.lastPinnedSkipLogAt >= PINNED_SKIP_LOG_INTERVAL_MS) {
        this.lastPinnedSkipLogAt = now;
        console.log(
          `BlockStore: eviction pass skipped ${skipped} pinned height(s)`,
        );
      }
    }
  }

  private gzPath(height: number) {
    return join(this.blocksDir, `${height}.json.gz`);
  }

  private legacyPath(height: number) {
    return join(this.blocksDir, `${height}.json`);
  }

  private async load(height: number): Promise<GQLBlock | null> {
    const hit = await this.readDisk(height);
    if (hit) {
      if (this.opts.normalize) {
        // normalize can grow the block, so measure the normalized object.
        const fromDisk = this.opts.normalize(hit.block);
        this.remember(height, fromDisk);
        return fromDisk;
      }
      this.remember(height, hit.block, hit.json);
      return hit.block;
    }
    let loaded: Loaded | null;
    if (this.opts.loader) {
      const block = await this.opts.loader(height);
      loaded = block && { block };
    } else {
      loaded = await this.loadFromSource(height);
    }
    if (!loaded) return null;
    const { block } = loaded;
    const json = this.remember(height, block, loaded.json);
    // onDecoded (index write) runs before writeDisk (disk cache write) so a
    // crash in between leaves the safe failure mode: no disk-cached file, so
    // the next `get(height)` re-fetches and re-indexes -- rather than a
    // disk-cached file with no index row, which would never be retried for a
    // pinned height (readDisk hits on disk-cache below, which never calls
    // onDecoded), permanently skipping that height's index. writeBlock is
    // INSERT OR IGNORE per row (see index/Index.ts), so re-indexing the same
    // block on a later re-fetch is a no-op, not a duplicate.
    if (this.opts.onDecoded?.(block) === false) return block;
    await this.writeDisk(height, json, loaded.gz);
    return block;
  }

  // A worker already serialised the block, so its JSON length stands in for
  // the stringify sizeCalculation would otherwise repeat on the main thread.
  private remember(
    height: number,
    block: GQLBlock,
    json = JSON.stringify(block),
  ): string {
    const raw = Math.max(1, Buffer.byteLength(json));
    this.memory.set(height, block, { size: heapSize(raw) });
    // A block larger than the whole budget is not stored, and must not be
    // reported as cached either.
    if (this.memory.has(height)) this.memorySizes.set(height, raw);
    return json;
  }

  private async loadFromSource(height: number): Promise<Loaded | null> {
    const { source, decode, pool } = this.opts;
    const decodeBytes = pool
      ? (bytes: Uint8Array) => pool.decode(height, bytes)
      : decode && (async (bytes: Uint8Array) => ({ block: decode(bytes) }));
    if (!source || !decodeBytes) {
      throw new Error('BlockStore needs a loader or a source and a decoder');
    }
    let bytes: Uint8Array;
    const s3Start = process.env.LOG_S3 === '1' ? Date.now() : 0;
    try {
      bytes = await source.fetchRaw(height);
    } catch (e) {
      if (process.env.LOG_S3 === '1')
        console.log(`s3 GET ${height} ${Date.now() - s3Start}ms (error)`);
      if (e instanceof BlockNotFound) {
        if (!this.opts.fallback) return null;
        this.noteFallback(height);
        const block = await this.opts.fallback(height);
        return block && { block };
      }
      throw e;
    }
    if (process.env.LOG_S3 === '1')
      console.log(`s3 GET ${height} ${Date.now() - s3Start}ms`);
    return decodeBytes(bytes);
  }

  /**
   * Summarises fallbacks rather than logging one per block: a lagging bucket,
   * or a misconfigured one where nothing is ever found, misses a whole run of
   * heights, and a line each would drown the service log without adding
   * anything the count does not already say.
   */
  private noteFallback(height: number) {
    const now = Date.now();
    this.fallbacksSinceLog++;
    if (now - this.lastFallbackLogAt < FALLBACK_LOG_INTERVAL_MS) return;
    const sinceLast = this.fallbacksSinceLog - 1;
    console.log(
      `archive missing block ${height}${sinceLast > 0 ? ` (and ${sinceLast} more)` : ''}, falling back to the node`,
    );
    this.lastFallbackLogAt = now;
    this.fallbacksSinceLog = 0;
  }

  private async readDisk(height: number): Promise<Loaded | null> {
    try {
      const gz = await fs.readFile(this.gzPath(height));
      if (this.opts.pool) return await this.opts.pool.gunzip(height, gz);
      const json = gunzipSync(gz, {
        maxOutputLength: MAX_BLOCK_BYTES,
      }).toString('utf8');
      return { block: JSON.parse(json) as GQLBlock, json };
    } catch {
      /* fall through to the legacy uncompressed path */
    }
    try {
      const json = await fs.readFile(this.legacyPath(height), 'utf8');
      return { block: JSON.parse(json) as GQLBlock, json };
    } catch {
      return null;
    }
  }

  private async writeDisk(height: number, json: string, compressed?: Buffer) {
    const gz = compressed ?? (await gzipAsync(json, { level: 1 }));
    const size = gz.length;
    // Unique per write: a load and a signature patch can write one height at
    // the same time, and sharing a name lets one rename the other's file away.
    const tmp = `${this.gzPath(height)}.${this.tmpSeq++}.tmp`;
    try {
      await fs.writeFile(tmp, gz);
      await fs.rename(tmp, this.gzPath(height));
    } catch (e) {
      await fs.rm(tmp, { force: true });
      throw e;
    }
    try {
      await fs.unlink(this.legacyPath(height));
    } catch {
      /* no legacy file for this height */
    }
    // Re-inserting on an existing key moves it to the end (most-recently-written)
    // so oldest-first eviction below stays accurate for rewrites (e.g. patchConsensus).
    const prevSize = this.diskSizes.get(height);
    if (prevSize != null) {
      this.diskSizes.delete(height);
      this.diskBytesTotal -= prevSize;
    }
    this.diskSizes.set(height, size);
    this.diskBytesTotal += size;
    await this.evictOverflow();
  }
}
