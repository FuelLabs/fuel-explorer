import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';

// Rows per DELETE to start with; adjusted so one statement, which holds
// SQLite's write lock, takes about TARGET_CHUNK_MS on whatever disk this is.
export const DRAIN_CHUNK_ROWS = 200;
const MIN_CHUNK_ROWS = 10;
const MAX_CHUNK_ROWS = 2000;
const TARGET_CHUNK_MS = 100;

export type DrainTable = { name: string; key: string };
export type DrainStats = {
  rows: number;
  chunks: number;
  maxChunkMs: number;
  totalMs: number;
};
export type DrainRequest = { path: string; tables: DrainTable[] };
export type DrainReply =
  | { hold: boolean }
  | { stats: DrainStats }
  | { error: string };
/** Runs `drop`, which can hold the write lock for minutes. */
export type AroundDrop = (drop: () => void) => Promise<void>;

// Deleting by primary key would touch random pages of any other index, so those
// go first. Reading one through takes no lock and leaves its pages in the OS
// cache; without that, DROP INDEX does the reads while holding the write lock.
async function dropIndexes(
  db: Database.Database,
  table: string,
  aroundDrop: AroundDrop,
) {
  const indexes = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
    )
    .all(table) as { name: string }[];
  for (const { name } of indexes) {
    db.prepare(`SELECT count(*) FROM ${table} INDEXED BY ${name}`).get();
    await aroundDrop(() => {
      const t = performance.now();
      db.exec(`DROP INDEX ${name}`);
      const ms = Math.round(performance.now() - t);
      if (ms >= 1000) console.log(`index: dropped ${name} in ${ms}ms`);
    });
  }
}

/**
 * Deletes every row in small statements, awaiting `pause` after each one. The
 * tables lose their secondary indexes.
 */
export async function drainTables(
  db: Database.Database,
  tables: DrainTable[],
  chunkRows: number,
  pause: (chunkMs: number) => Promise<void>,
  aroundDrop: AroundDrop = async (drop) => drop(),
): Promise<DrainStats> {
  const started = performance.now();
  const stats = { rows: 0, chunks: 0, maxChunkMs: 0, totalMs: 0 };
  let limit = chunkRows;
  for (const { name, key } of tables) {
    await dropIndexes(db, name, aroundDrop);
    const del = db.prepare(
      `DELETE FROM ${name} WHERE (${key}) IN (SELECT ${key} FROM ${name} LIMIT ?)`,
    );
    for (;;) {
      const t = performance.now();
      const { changes } = del.run(limit);
      const ms = performance.now() - t;
      if (changes === 0) break;
      stats.rows += changes;
      stats.chunks++;
      stats.maxChunkMs = Math.max(stats.maxChunkMs, Math.round(ms));
      if (ms > TARGET_CHUNK_MS)
        limit = Math.max(MIN_CHUNK_ROWS, Math.floor(limit / 2));
      else if (ms < TARGET_CHUNK_MS / 4)
        limit = Math.min(MAX_CHUNK_ROWS, limit + chunkRows);
      await pause(ms);
    }
  }
  stats.totalMs = Math.round(performance.now() - started);
  return stats;
}

// Under tsx and jest the worker is still .ts and needs tsx's require hook.
const fromSource = __filename.endsWith('.ts');

/**
 * Runs `drainTables` on its own thread and connection. `onHold(true)` must stop
 * this thread's writes to the file before it returns.
 */
export function drainInWorker(
  request: DrainRequest,
  onHold: (held: boolean) => void,
): {
  done: Promise<DrainStats>;
  stop: () => void;
} {
  const worker = new Worker(
    join(__dirname, fromSource ? 'drainWorker.ts' : 'drainWorker.js'),
    {
      workerData: request,
      execArgv: fromSource ? ['--require', require.resolve('tsx/cjs')] : [],
    },
  );
  const done = new Promise<DrainStats>((resolve, reject) => {
    worker.on('message', (reply: DrainReply) => {
      if ('hold' in reply) {
        onHold(reply.hold);
        if (reply.hold) worker.postMessage('held');
      } else if ('error' in reply)
        reject(new Error(`drain failed: ${reply.error}`));
      else resolve(reply.stats);
    });
    worker.on('error', reject);
    // A no-op once the reply has settled the promise.
    worker.on('exit', (code) =>
      reject(new Error(`drain worker exited with code ${code}`)),
    );
  });
  return { done, stop: () => void worker.terminate() };
}
