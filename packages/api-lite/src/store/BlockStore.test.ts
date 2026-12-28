import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { sampleBlockBytes, sampleFee } from '../../test/helpers/sampleBlock';
import { BlockNotFound, MAX_BLOCK_BYTES } from '../s3/S3BlockSource';
import { OverloadedError } from '../util/Gate';
import { BlockStore } from './BlockStore';
import { DecodeWorkerPool } from './DecodeWorkerPool';

function fakeBlock(height: number, pad = 0) {
  return {
    __typename: 'Block',
    id: `0x${height.toString(16).padStart(64, '0')}`,
    height: String(height),
    header: { height: String(height), time: '0' },
    transactions: [],
    pad: 'x'.repeat(pad),
  } as any;
}

function makeStore(
  overrides: Partial<ConstructorParameters<typeof BlockStore>[0]> = {},
) {
  const calls: number[] = [];
  const store = new BlockStore({
    source: {
      fetchRaw: async (h) => {
        calls.push(h);
        if (h === 404) throw new BlockNotFound(h);
        return new Uint8Array([h & 0xff]);
      },
    },
    decode: (bytes) => fakeBlock(bytes[0]),
    dataDir: mkdtempSync(join(tmpdir(), 'bs-')),
    memoryBytes: 10_000,
    diskBytes: 10_000_000,
    concurrency: 4,
    ...overrides,
  });
  return { store, calls };
}

// The archive lags the chain at the tip: the recorder publishes a block a
// little after it is produced, so asking for it can miss. Without a fallback
// that miss becomes a gap the index can never advance past.
describe('BlockStore fallback', () => {
  it('asks the fallback for a height the archive does not have', async () => {
    const asked: number[] = [];
    const decoded: number[] = [];
    const { store } = makeStore({
      fallback: async (h) => {
        asked.push(h);
        return fakeBlock(h);
      },
      onDecoded: (b) => decoded.push(Number(b.height)),
    });

    const block = await store.get(404); // makeStore's source reports this as absent
    expect(asked).toEqual([404]);
    expect(block?.height).toBe('404');
    // Same path as any other block: it is indexed and cached, not special-cased.
    expect(decoded).toEqual([404]);
    expect((await store.get(404))?.height).toBe('404');
    expect(asked).toEqual([404]);
  });

  it('returns null for a missing height when no fallback is configured', async () => {
    const { store } = makeStore();
    expect(await store.get(404)).toBeNull();
  });

  // A broken archive must surface as itself. Falling back here would quietly
  // move every read to the node and hide the outage.
  it('does not fall back when the read fails for another reason', async () => {
    let fallbackCalls = 0;
    const { store } = makeStore({
      source: {
        fetchRaw: async () => {
          throw new Error('archive exploded');
        },
      },
      fallback: async (h) => {
        fallbackCalls++;
        return fakeBlock(h);
      },
    });

    await expect(store.get(50)).rejects.toThrow('archive exploded');
    expect(fallbackCalls).toBe(0);
  });

  it('summarises fallbacks instead of logging one line per block', async () => {
    const logs: string[] = [];
    const spy = jest
      .spyOn(console, 'log')
      .mockImplementation((m?: unknown) => void logs.push(String(m)));
    let now = 1_000_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const lines = () =>
      logs.filter((l) => l.includes('falling back to the node'));
    try {
      const { store } = makeStore({
        source: {
          fetchRaw: async (h: number) => {
            throw new BlockNotFound(h);
          },
        },
        fallback: async (h) => fakeBlock(h),
      });

      for (const h of [404, 405, 406, 407]) {
        expect((await store.get(h))?.height).toBe(String(h));
      }
      // Four misses, one line.
      expect(lines()).toHaveLength(1);

      // The next interval reports how many it stood in for.
      now += 61_000;
      await store.get(408);
      expect(lines()).toHaveLength(2);
      expect(lines()[1]).toContain('and 3 more');
    } finally {
      clock.mockRestore();
      spy.mockRestore();
    }
  });
});

describe('BlockStore', () => {
  it('fetches once then serves from memory', async () => {
    const { store, calls } = makeStore();
    expect((await store.get(7))?.height).toBe('7');
    expect((await store.get(7))?.height).toBe('7');
    expect(calls).toEqual([7]);
  });

  it('returns null for missing', async () => {
    const { store } = makeStore();
    expect(await store.get(404)).toBeNull();
  });

  it('serves from disk after memory eviction', async () => {
    const { store, calls } = makeStore({
      decode: (bytes) => fakeBlock(bytes[0], 6000),
    });
    await store.get(1);
    await store.get(2);
    await store.get(1);
    expect(calls).toEqual([1, 2]);
    expect(
      readdirSync(join((store as any).opts.dataDir, 'blocks')).sort(),
    ).toEqual(['1.json.gz', '2.json.gz']);
  });

  it('writeDisk gzips to <height>.json.gz and readDisk gunzips it back', async () => {
    const { store } = makeStore();
    const decoded = await store.get(42);
    expect(decoded?.height).toBe('42');
    const dataDir = (store as any).opts.dataDir;
    const blocksDir = join(dataDir, 'blocks');
    expect(readdirSync(blocksDir)).toEqual(['42.json.gz']);
    const raw = readFileSync(join(blocksDir, '42.json.gz'));
    expect(() => JSON.parse(raw.toString('utf8'))).toThrow();
    const gunzipped = JSON.parse(gunzipSync(raw).toString('utf8'));
    expect(gunzipped.height).toBe('42');
  });

  // A disk cache file that inflates past the limit is handled the same as a
  // corrupt one: readDisk's catch already falls through to the legacy path
  // and then to a miss, so this must not throw or wedge the cache.
  it('treats a disk cache file that inflates past the limit like a corrupt file', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bs-toolarge-'));
    mkdirSync(join(dataDir, 'blocks'), { recursive: true });
    // Valid JSON once inflated, so size is the only thing that can fail --
    // an invalid payload would hit the same catch via JSON.parse and pass
    // whether or not the output bound is applied.
    const big = JSON.stringify(fakeBlock(77, MAX_BLOCK_BYTES));
    writeFileSync(join(dataDir, 'blocks', '77.json.gz'), gzipSync(big));
    const { store, calls } = makeStore({ dataDir });

    const block = await store.get(77);
    expect(block?.height).toBe('77');
    expect(calls).toEqual([77]); // fell through to the source, same as a corrupt file
  });

  it('reads a legacy plain .json file from disk without refetching', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bs-legacy-'));
    mkdirSync(join(dataDir, 'blocks'), { recursive: true });
    writeFileSync(
      join(dataDir, 'blocks', '55.json'),
      JSON.stringify(fakeBlock(55)),
    );
    const { store } = makeStore({
      dataDir,
      source: {
        fetchRaw: async () => {
          throw new Error('should not refetch');
        },
      },
    });
    const block = await store.get(55);
    expect(block?.height).toBe('55');
  });

  it('evicts oldest-first across mixed .json and .json.gz extensions', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bs-mixed-'));
    const blocksDir = join(dataDir, 'blocks');
    mkdirSync(blocksDir, { recursive: true });
    writeFileSync(join(blocksDir, '1.json'), JSON.stringify(fakeBlock(1)));
    writeFileSync(
      join(blocksDir, '2.json.gz'),
      gzipSync(JSON.stringify(fakeBlock(2))),
    );
    const { store } = makeStore({ dataDir, diskBytes: 1 });
    await store.get(100);
    expect(readdirSync(blocksDir).sort()).toEqual(['100.json.gz']);
  });

  it('sums both files for a height that has both extensions on disk, and evicts them together', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bs-dup-'));
    const blocksDir = join(dataDir, 'blocks');
    mkdirSync(blocksDir, { recursive: true });
    writeFileSync(join(blocksDir, '5.json'), JSON.stringify(fakeBlock(5)));
    writeFileSync(
      join(blocksDir, '5.json.gz'),
      gzipSync(JSON.stringify(fakeBlock(5))),
    );
    const sum5 =
      statSync(join(blocksDir, '5.json')).size +
      statSync(join(blocksDir, '5.json.gz')).size;
    const { store } = makeStore({ dataDir, diskBytes: sum5 + 1 });
    expect((store as any).diskBytesTotal).toBe(sum5);
    await store.get(6); // pushes the total over cap, evicting height 5 (the only tracked entry)
    const files = readdirSync(blocksDir).sort();
    expect(files).not.toContain('5.json');
    expect(files).not.toContain('5.json.gz');
    expect(files).toEqual(['6.json.gz']);
  });

  it('evictOverflow skips a pinned height, evicting the next oldest unpinned entry instead, and logs how many were skipped', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bs-pinned-'));
    const blocksDir = join(dataDir, 'blocks');
    mkdirSync(blocksDir, { recursive: true });
    const gzSize = (h: number) =>
      gzipSync(JSON.stringify(fakeBlock(h)), { level: 1 }).length;
    writeFileSync(
      join(blocksDir, '1.json.gz'),
      gzipSync(JSON.stringify(fakeBlock(1))),
    );
    writeFileSync(
      join(blocksDir, '2.json.gz'),
      gzipSync(JSON.stringify(fakeBlock(2))),
    );
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const { store } = makeStore({
      dataDir,
      diskBytes: gzSize(1) + gzSize(100) + 5,
      pinned: () => new Set([1]),
    });
    await store.get(100);
    const files = readdirSync(blocksDir).sort();
    expect(files).toEqual(['1.json.gz', '100.json.gz']);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('skipped 1 pinned'),
    );
    logSpy.mockRestore();
  });

  it('rate-limits the pinned-skip log so a busy backfill does not spam it once per write', async () => {
    jest.useFakeTimers();
    try {
      const dataDir = mkdtempSync(join(tmpdir(), 'bs-pinned-spam-'));
      const blocksDir = join(dataDir, 'blocks');
      mkdirSync(blocksDir, { recursive: true });
      writeFileSync(
        join(blocksDir, '1.json.gz'),
        gzipSync(JSON.stringify(fakeBlock(1))),
      );
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const { store } = makeStore({
        dataDir,
        diskBytes: 1, // height 1 is pinned and can never be evicted down to this cap
        pinned: () => new Set([1]),
      });
      await store.get(100);
      await store.get(101);
      await store.get(102);
      const skipLogs = logSpy.mock.calls.filter((c) =>
        String(c[0]).includes('skipped'),
      );
      expect(skipLogs).toHaveLength(1);

      // Once the rate-limit window has passed, the next skip logs again.
      jest.advanceTimersByTime(61_000);
      await store.get(103);
      const skipLogsAfter = logSpy.mock.calls.filter((c) =>
        String(c[0]).includes('skipped'),
      );
      expect(skipLogsAfter).toHaveLength(2);

      logSpy.mockRestore();
    } finally {
      jest.useRealTimers();
    }
  });

  it('evictDisk backstop also honors pinned heights', async () => {
    const gzSize = (h: number) =>
      gzipSync(JSON.stringify(fakeBlock(h)), { level: 1 }).length;
    const { store } = makeStore({
      diskBytes: gzSize(1) + gzSize(3) + 5,
      memoryBytes: 1,
      pinned: () => new Set([1]),
    });
    await store.get(1);
    await store.get(2);
    await store.get(3);
    await store.evictDisk();
    const files = readdirSync(
      join((store as any).opts.dataDir, 'blocks'),
    ).sort();
    expect(files).toContain('1.json.gz');
  });

  it('evictOverflow is a safe no-op when every cached height is pinned, even above diskBytes; unpinning one lets the next pass evict it', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bs-allpinned-'));
    const blocksDir = join(dataDir, 'blocks');
    mkdirSync(blocksDir, { recursive: true });
    writeFileSync(
      join(blocksDir, '1.json.gz'),
      gzipSync(JSON.stringify(fakeBlock(1))),
    );
    writeFileSync(
      join(blocksDir, '2.json.gz'),
      gzipSync(JSON.stringify(fakeBlock(2))),
    );
    writeFileSync(
      join(blocksDir, '3.json.gz'),
      gzipSync(JSON.stringify(fakeBlock(3))),
    );
    const pinnedSet = new Set([1, 2, 3]);
    const { store } = makeStore({
      dataDir,
      diskBytes: 1, // every entry is pinned, so the cache can never shrink to this
      pinned: () => pinnedSet,
    });

    const removed = await store.evictDisk();
    expect(removed).toBe(0);
    expect(readdirSync(blocksDir).sort()).toEqual([
      '1.json.gz',
      '2.json.gz',
      '3.json.gz',
    ]);
    expect((store as any).diskBytesTotal).toBeGreaterThan(
      (store as any).opts.diskBytes,
    );

    // Unpin height 1: the next eviction pass can now bring the cache down.
    pinnedSet.delete(1);
    await store.evictDisk();
    const files = readdirSync(blocksDir).sort();
    expect(files).not.toContain('1.json.gz');
  });

  it('getRange keeps order and fires onDecoded per decode', async () => {
    const seen: number[] = [];
    const { store } = makeStore({
      onDecoded: (b) => seen.push(Number(b.height)),
    });
    const blocks = await store.getRange(10, 13);
    expect(blocks.map((b) => b?.height)).toEqual(['10', '11', '12', '13']);
    expect(seen.sort()).toEqual([10, 11, 12, 13]);
    await store.get(10);
    expect(seen).toHaveLength(4);
  });

  // A crash between the index write (onDecoded) and the disk-cache write
  // (writeDisk) must leave "not yet indexed, not yet disk-cached" -- so the
  // next get() re-fetches and re-indexes -- rather than "disk-cached but
  // never indexed", which would be permanent for a pinned height (see the
  // disk-cache-hit test below: a disk hit never calls onDecoded again).
  it('onDecoded fires before the block is written to disk', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bs-order-'));
    const gzPath = join(dataDir, 'blocks', '9.json.gz');
    let existedAtOnDecoded: boolean | undefined;
    const { store } = makeStore({
      dataDir,
      onDecoded: () => {
        existedAtOnDecoded = existsSync(gzPath);
      },
    });
    await store.get(9);
    expect(existedAtOnDecoded).toBe(false);
    expect(existsSync(gzPath)).toBe(true);
  });

  it('offers a block again when onDecoded refused it, instead of caching it on disk', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bs-refused-'));
    const gzPath = join(dataDir, 'blocks', '1.json.gz');
    let held = true;
    const { store } = makeStore({
      dataDir,
      decode: (bytes) => fakeBlock(bytes[0], 6000),
      onDecoded: () => !held,
    });
    expect((await store.get(1))?.height).toBe('1');
    expect(existsSync(gzPath)).toBe(false);
    held = false;
    await store.get(2); // evicts 1 from the small in-memory cache
    await store.get(1);
    expect(existsSync(gzPath)).toBe(true);
  });

  // Documents an invariant the caller (Indexer.writeOnly, wired as
  // BlockStore's onDecoded) relies on: a disk-cache hit in load() returns
  // early and never calls onDecoded, since that height was already indexed
  // the first time it was fetched and decoded.
  it('does not fire onDecoded on a disk-cache hit, only on the fetch/decode that first wrote the file', async () => {
    const seen: number[] = [];
    const { store } = makeStore({
      decode: (bytes) => fakeBlock(bytes[0], 6000),
      onDecoded: (b) => seen.push(Number(b.height)),
    });
    await store.get(1);
    await store.get(2); // evicts 1 from the small in-memory cache
    expect(seen).toEqual([1, 2]);
    await store.get(1); // memory miss -> disk hit, must not re-fire onDecoded
    expect(seen).toEqual([1, 2]);
  });

  it('cached() is newest first', async () => {
    const { store } = makeStore();
    await store.getRange(1, 3);
    expect(store.cached().map((b) => b.height)).toEqual(['3', '2', '1']);
  });

  it('patchConsensus updates the cached block in memory and rewrites disk', async () => {
    const { store } = makeStore();
    await store.get(5);
    store.patchConsensus(5, '0xabc');
    expect((await store.get(5))?.consensus).toEqual({
      __typename: 'PoAConsensus',
      signature: '0xabc',
    });
    // Disk write is fire-and-forget; give it a tick before reading the file back via a fresh store.
    await new Promise((r) => setTimeout(r, 20));
    const dataDir = (store as any).opts.dataDir;
    const { store: reloaded } = makeStore({
      dataDir,
      source: {
        fetchRaw: async () => {
          throw new Error('should not refetch');
        },
      },
    });
    expect((await reloaded.get(5))?.consensus).toEqual({
      __typename: 'PoAConsensus',
      signature: '0xabc',
    });
  });

  it('patchConsensus is a no-op when the height is not cached', async () => {
    const { store } = makeStore();
    expect(() => store.patchConsensus(999, '0xabc')).not.toThrow();
  });

  describe('with a loader (rpc source)', () => {
    function makeLoaderStore(
      overrides: Partial<ConstructorParameters<typeof BlockStore>[0]> = {},
    ) {
      const calls: number[] = [];
      const store = new BlockStore({
        loader: async (h) => {
          calls.push(h);
          if (h === 404) return null;
          return fakeBlock(h);
        },
        dataDir: mkdtempSync(join(tmpdir(), 'bs-loader-')),
        memoryBytes: 10_000,
        diskBytes: 10_000_000,
        concurrency: 4,
        ...overrides,
      });
      return { store, calls };
    }

    it('uses the loader instead of source.fetchRaw + decode, caching to memory and disk', async () => {
      const { store, calls } = makeLoaderStore();
      expect((await store.get(7))?.height).toBe('7');
      expect((await store.get(7))?.height).toBe('7');
      expect(calls).toEqual([7]);
      expect(readdirSync(join((store as any).opts.dataDir, 'blocks'))).toEqual([
        '7.json.gz',
      ]);
    });

    it('returns null when the loader returns null', async () => {
      const { store } = makeLoaderStore();
      expect(await store.get(404)).toBeNull();
    });

    it('fires onDecoded when the loader supplies a block', async () => {
      const seen: number[] = [];
      const { store } = makeLoaderStore({
        onDecoded: (b) => seen.push(Number(b.height)),
      });
      await store.get(9);
      expect(seen).toEqual([9]);
    });
  });

  it('evictDisk is a no-op backstop once writeDisk has already kept the store under cap', async () => {
    // writeDisk evicts synchronously as it writes, so by the time an
    // interval/boot call to evictDisk() runs there is normally nothing left
    // to remove; this is exactly that steady-state case.
    const gzSize = (h: number) =>
      gzipSync(JSON.stringify(fakeBlock(h)), { level: 1 }).length;
    const { store } = makeStore({
      diskBytes: gzSize(2) + gzSize(3) + 10,
      memoryBytes: 1,
    });
    await store.get(1);
    await store.get(2);
    await store.get(3);
    expect(
      readdirSync(join((store as any).opts.dataDir, 'blocks')),
    ).not.toContain('1.json.gz');
    const removed = await store.evictDisk();
    expect(removed).toBe(0);
  });

  it('evictDisk cleans up files that landed on disk outside the tracked store (drift backstop)', async () => {
    const gzSize = (h: number) =>
      gzipSync(JSON.stringify(fakeBlock(h)), { level: 1 }).length;
    const { store } = makeStore({
      diskBytes: gzSize(1) + gzSize(2) + 5,
      memoryBytes: 1,
    });
    await store.get(1);
    await store.get(2); // store's own running total is now ~2 blocks, still under cap
    const dataDir = (store as any).opts.dataDir;
    const blocksDir = join(dataDir, 'blocks');
    // Simulate a file written by something other than this store's writeDisk
    // (e.g. left over from a previous process), so the running total never saw it;
    // it pushes the *actual* on-disk total over the cap even though the store
    // still thinks it's fine.
    writeFileSync(
      join(blocksDir, '999.json'),
      JSON.stringify(fakeBlock(999, 3000)),
    );
    const removed = await store.evictDisk();
    expect(removed).toBeGreaterThanOrEqual(1);
  });

  it('writeDisk evicts oldest-first synchronously so the disk total never overshoots diskBytes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bs-overshoot-'));
    // Gzip output length can vary by a byte or two between otherwise
    // near-identical blocks, so the cap is sized from the actual gzip
    // size of the 3 heights expected to survive rather than assumed equal.
    const gzSize = (h: number) =>
      gzipSync(JSON.stringify(fakeBlock(h)), { level: 1 }).length;
    const cap = gzSize(102) + gzSize(103) + gzSize(104);
    const { store } = makeStore({ dataDir, diskBytes: cap });
    for (let h = 100; h < 105; h++) await store.get(h);
    const files = readdirSync(join(dataDir, 'blocks'));
    expect(files.length).toBeLessThanOrEqual(3);
    // The 3 most recently written blocks (102, 103, 104) survive; the 2 oldest
    // (100, 101) are evicted as soon as the cap is exceeded, not after the fact.
    expect(files.sort()).toEqual(['102.json.gz', '103.json.gz', '104.json.gz']);
  });

  it('accounts memory eviction using the heap multiplier, not the raw serialized size', async () => {
    // Two blocks whose *raw* JSON sizes both fit comfortably under
    // memoryBytes, but whose heap-adjusted sizes (raw * HEAP_BYTES_MULTIPLIER)
    // do not -- if the LRU only ever compared raw bytes to memoryBytes, both
    // would still be resident in memory after fetching the second one.
    const { store } = makeStore({
      decode: (bytes) => fakeBlock(bytes[0], 3000),
      // Each block's raw JSON size is ~3171B (two fit easily, ~6342B total),
      // but its heap-adjusted size is ~3171 * 2.5 = ~7928B, so two together
      // (~15856B) exceed this budget even though their raw sizes don't.
      memoryBytes: 10_000,
    });
    await store.get(1);
    await store.get(2);
    // Height 1 must have been evicted from the in-memory LRU once the
    // heap-adjusted size of both blocks exceeded memoryBytes -- even though
    // their raw serialized sizes together stayed under it. (get(1) again
    // would still resolve, but from the on-disk cache, which masks a memory
    // miss -- see 'serves from disk after memory eviction' above -- so the
    // LRU's own membership is asserted directly instead.)
    expect((store as any).memory.has(1)).toBe(false);
    expect((store as any).memory.has(2)).toBe(true);
  });

  it('sizeOf() still reports the raw serialized size, unaffected by the heap multiplier', async () => {
    // charts.ts's blockSize() reports this to users as the block's on-disk
    // size, so it must not be inflated by the internal heap-accounting
    // multiplier applied to the LRU's own eviction bookkeeping.
    const { store } = makeStore({
      decode: (bytes) => fakeBlock(bytes[0], 100),
    });
    const block = await store.get(1);
    const raw = Buffer.byteLength(JSON.stringify(block));
    expect(store.sizeOf(1)).toBe(raw);
  });

  it('stringifies a freshly loaded block exactly once, reusing it for size accounting and the disk write', async () => {
    // Two heap-adjusted blocks exceed memoryBytes, so get(1) after get(2) is a disk hit.
    const { store } = makeStore({
      decode: (bytes) => fakeBlock(bytes[0], 3000),
    });
    const spy = jest.spyOn(JSON, 'stringify');
    try {
      await store.get(1); // fresh fetch: sizeCalculation and writeDisk must share one stringify
      expect(spy).toHaveBeenCalledTimes(1);

      spy.mockClear();
      await store.get(2); // also a fresh fetch: one stringify, independent of height 1's
      expect(spy).toHaveBeenCalledTimes(1);
      expect((store as any).memory.has(1)).toBe(false); // confirms the eviction this test relies on

      spy.mockClear();
      await store.get(1); // memory miss -> disk hit: must reuse the decompressed string, no stringify at all
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('writes a gzip file at level 1 that round-trips to the original block', async () => {
    const { store } = makeStore();
    const decoded = await store.get(77);
    const dataDir = (store as any).opts.dataDir;
    const gz = readFileSync(join(dataDir, 'blocks', '77.json.gz'));
    // The gzip header's XFL byte is 4 for the fastest level.
    expect(gz[8]).toBe(4);
    expect(JSON.parse(gunzipSync(gz).toString('utf8'))).toEqual(decoded);
  });

  it('getRange stores null at a failing height and keeps the rest of the range', async () => {
    const { store } = makeStore({
      source: {
        fetchRaw: async (h) => {
          if (h === 12) throw new Error('boom');
          return new Uint8Array([h]);
        },
      },
    });
    const blocks = await store.getRange(10, 14);
    expect(blocks.map((b) => b?.height ?? null)).toEqual([
      '10',
      '11',
      null,
      '13',
      '14',
    ]);
  });

  it('getRange logs one line for a failing height, without the stack, unless LOG_S3=1', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const prevLogS3 = process.env.LOG_S3;
    Reflect.deleteProperty(process.env, 'LOG_S3');
    try {
      const err = new TypeError('terminated');
      (err as { cause?: unknown }).cause = { code: 'UND_ERR_SOCKET' };
      const { store } = makeStore({
        source: {
          fetchRaw: async (h) => {
            if (h === 12) throw err;
            return new Uint8Array([h]);
          },
        },
      });

      await store.getRange(10, 14);

      const call = errors.mock.calls.find((c) =>
        String(c[0]).includes('height 12'),
      );
      expect(call).toBeDefined();
      expect(call).toHaveLength(1);
      expect(call?.[0]).toBe(
        'BlockStore.getRange: height 12 failed, storing null: TypeError: terminated (cause.code=UND_ERR_SOCKET)',
      );
    } finally {
      errors.mockRestore();
      if (prevLogS3 === undefined)
        Reflect.deleteProperty(process.env, 'LOG_S3');
      else process.env.LOG_S3 = prevLogS3;
    }
  });

  it('getRange keeps the full error object when LOG_S3=1', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const prevLogS3 = process.env.LOG_S3;
    process.env.LOG_S3 = '1';
    try {
      const err = new Error('boom');
      const { store } = makeStore({
        source: {
          fetchRaw: async (h) => {
            if (h === 12) throw err;
            return new Uint8Array([h]);
          },
        },
      });

      await store.getRange(10, 14);

      const call = errors.mock.calls.find((c) =>
        String(c[0]).includes('height 12'),
      );
      expect(call).toBeDefined();
      expect(call).toHaveLength(2);
      expect(call?.[1]).toBe(err);
    } finally {
      errors.mockRestore();
      if (prevLogS3 === undefined)
        Reflect.deleteProperty(process.env, 'LOG_S3');
      else process.env.LOG_S3 = prevLogS3;
    }
  });
});

describe('BlockStore with a decode worker pool', () => {
  let pool: DecodeWorkerPool;
  beforeAll(() => {
    pool = new DecodeWorkerPool({ size: 1, chainId: 9889, fee: sampleFee });
  });
  afterAll(() => pool.close());

  it('decodes through the pool, caches the gzip it returns, and reads disk hits back through it', async () => {
    const calls: number[] = [];
    const seen: number[] = [];
    const store = new BlockStore({
      source: {
        fetchRaw: async (h) => {
          calls.push(h);
          return sampleBlockBytes(h);
        },
      },
      pool,
      dataDir: mkdtempSync(join(tmpdir(), 'bs-pool-')),
      memoryBytes: 1, // every block is evicted from memory at once, so the second read is a disk hit
      diskBytes: 10_000_000,
      concurrency: 4,
      onDecoded: (b) => seen.push(Number(b.height)),
    });
    const block = await store.get(500);
    expect(block?.height).toBe('500');
    expect(block?.transactions).toHaveLength(2);
    expect(seen).toEqual([500]);
    const blocksDir = join(store.opts.dataDir, 'blocks');
    expect(readdirSync(blocksDir)).toEqual(['500.json.gz']);
    expect(
      JSON.parse(
        gunzipSync(readFileSync(join(blocksDir, '500.json.gz'))).toString(
          'utf8',
        ),
      ),
    ).toEqual(block);

    expect((await store.get(500))?.id).toBe(block?.id);
    expect(calls).toEqual([500]);
    expect(seen).toEqual([500]);
  });

  it('sizes the memory entry from the JSON the pool returned', async () => {
    const store = new BlockStore({
      source: { fetchRaw: async (h) => sampleBlockBytes(h) },
      pool,
      dataDir: mkdtempSync(join(tmpdir(), 'bs-pool-size-')),
      memoryBytes: 10_000_000,
      diskBytes: 10_000_000,
      concurrency: 4,
    });
    const block = await store.get(12);
    expect(store.sizeOf(12)).toBe(Buffer.byteLength(JSON.stringify(block)));
  });

  it('surfaces a worker decode failure as a rejected load naming the height', async () => {
    const store = new BlockStore({
      source: { fetchRaw: async () => new Uint8Array([1, 2, 3]) },
      pool,
      dataDir: mkdtempSync(join(tmpdir(), 'bs-pool-err-')),
      memoryBytes: 10_000,
      diskBytes: 10_000_000,
      concurrency: 4,
    });
    await expect(store.get(31)).rejects.toThrow(/block 31/);
  });
});

describe('BlockStore normalize', () => {
  it('applies normalize to disk hits', async () => {
    const { store } = makeStore();
    await store.get(3);
    const dir = (store as any).opts.dataDir;
    const fresh = new BlockStore({
      ...(store as any).opts,
      dataDir: dir,
      normalize: (b: any) => ({ ...b, normalized: true }),
    });
    const hit = (await fresh.get(3)) as any;
    expect(hit.normalized).toBe(true);
  });
});

// A load that never settles used to keep its inflight entry forever, so every
// later get() for that height got the same dead promise back and the indexer
// could never advance past it -- the retry asked for the same heights and hung
// identically.
describe('BlockStore.get when a load never settles', () => {
  it('abandons the slot and lets a later request start a fresh load', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let hangingCalls = 0;
      let hang = true;
      const { store } = makeStore({
        loader: async (h: number) => {
          if (hang) {
            hangingCalls++;
            return new Promise<never>(() => {});
          }
          return fakeBlock(h);
        },
        loadTimeoutMs: 50,
      });

      expect(await store.get(10)).toBeNull();
      expect(hangingCalls).toBe(1);
      expect(errors).toHaveBeenCalledWith(
        expect.stringContaining('abandoning it so a later request'),
      );

      // The retry must not be handed the original dead promise.
      hang = false;
      const block = await store.get(10);
      expect(block?.height).toBe('10');
      expect(hangingCalls).toBe(1);
    } finally {
      errors.mockRestore();
    }
  });

  it('dedupes concurrent requests for the same height onto one load', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let calls = 0;
      const { store } = makeStore({
        loader: async (h: number) => {
          calls++;
          return fakeBlock(h);
        },
        // Generous next to the work below, so this exercises dedup and not
        // the timeout racing the second load's own disk write.
        loadTimeoutMs: 5_000,
      });

      const a = store.get(13);
      const b = store.get(13);
      const c = store.get(13);
      expect((await a)?.height).toBe('13');
      expect((await b)?.height).toBe('13');
      expect((await c)?.height).toBe('13');
      // One loader call served all three callers.
      expect(calls).toBe(1);
    } finally {
      errors.mockRestore();
    }
  });
});

describe('BlockStore under load', () => {
  const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

  function slowStore(
    overrides: Partial<ConstructorParameters<typeof BlockStore>[0]> = {},
  ) {
    const state = { active: 0, peak: 0, started: [] as number[] };
    const waiting: (() => void)[] = [];
    const { store } = makeStore({
      loader: async (h: number) => {
        state.started.push(h);
        state.active += 1;
        state.peak = Math.max(state.peak, state.active);
        await new Promise<void>((r) => waiting.push(r));
        state.active -= 1;
        return fakeBlock(h);
      },
      ...overrides,
    });
    const releaseAll = () => {
      for (const r of waiting.splice(0)) r();
    };
    return { store, state, releaseAll };
  }

  it('caps source calls across every concurrent caller, not per caller', async () => {
    const { store, state, releaseAll } = slowStore();
    const pages = Promise.all([
      ...Array.from({ length: 10 }, (_, i) =>
        store.getRange(i * 10, i * 10 + 9),
      ),
      ...Array.from({ length: 50 }, (_, i) => store.get(1000 + i)),
    ]);
    let done = false;
    void pages.then(() => {
      done = true;
    });
    while (!done) {
      releaseAll();
      await tick(1);
    }
    expect(state.peak).toBe(8);
    expect(state.started.length).toBe(150);
  });

  it('keeps the cap while timed-out loads are still running underneath', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { store, state } = slowStore({ loadTimeoutMs: 40 });
      expect(
        await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((h) => store.get(h))),
      ).toEqual(Array(8).fill(null));
      const retry = store.get(1);
      await tick(30);
      expect(state.active).toBe(8);
      // The hard limit frees the slots of loads that never settle.
      await tick(150);
      expect(state.started.length).toBe(9);
      expect(await retry).toBeNull();
    } finally {
      errors.mockRestore();
    }
  });

  it('loads for the tip while user loads fill every slot and the queue', async () => {
    const { store, state, releaseAll } = slowStore();
    const users = Array.from({ length: 30 }, (_, i) => store.get(i));
    await tick();
    const tip = store.getRange(500, 501, 'system');
    await tick();
    expect(state.started).toEqual(expect.arrayContaining([500, 501]));
    let done = false;
    void Promise.all([tip, ...users]).then(() => {
      done = true;
    });
    while (!done) {
      releaseAll();
      await tick(1);
    }
    expect((await tip).map((b) => b?.height)).toEqual(['500', '501']);
  });

  it('refuses loads past the queue limit instead of reporting them missing', async () => {
    const { store, releaseAll } = slowStore({ maxQueuedLoads: 2 });
    const accepted = Array.from({ length: 10 }, (_, h) => store.get(h));
    await tick();
    await expect(store.get(20)).rejects.toBeInstanceOf(OverloadedError);
    await expect(store.getRange(21, 22)).rejects.toBeInstanceOf(
      OverloadedError,
    );
    let done = false;
    void Promise.all(accepted).then(() => {
      done = true;
    });
    while (!done) {
      releaseAll();
      await tick(1);
    }
  });

  it('writes concurrent signature patches of one height without losing the file', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { store } = makeStore();
      await store.get(5);
      for (let i = 0; i < 50; i++) store.patchConsensus(5, `0x${i}`);
      await tick(50);
      expect(errors).not.toHaveBeenCalled();
      const dir = join((store as any).opts.dataDir, 'blocks');
      expect(readdirSync(dir)).toEqual(['5.json.gz']);
      const saved = JSON.parse(
        gunzipSync(readFileSync(join(dir, '5.json.gz'))).toString('utf8'),
      );
      expect(saved.consensus.signature).toBe('0x49');
    } finally {
      errors.mockRestore();
    }
  });

  it('evictDisk forgets a tracked file that is gone and does not stat known ones', async () => {
    const { store } = makeStore();
    await store.getRange(1, 5);
    const dir = join((store as any).opts.dataDir, 'blocks');
    unlinkSync(join(dir, '3.json.gz'));
    const stat = jest.spyOn(promises, 'stat');
    try {
      await store.evictDisk();
      expect(stat).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
    }
    const sizes: Map<number, number> = (store as any).diskSizes;
    expect([...sizes.keys()].sort()).toEqual([1, 2, 4, 5]);
    expect((store as any).diskBytesTotal).toBe(
      [...sizes.values()].reduce((a, b) => a + b, 0),
    );
  });

  it('deletes temporary files left by an interrupted write at startup', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bs-tmp-'));
    mkdirSync(join(dataDir, 'blocks'));
    writeFileSync(join(dataDir, 'blocks', '9.json.gz.3.tmp'), 'partial');
    makeStore({ dataDir });
    expect(readdirSync(join(dataDir, 'blocks'))).toEqual([]);
  });
});
