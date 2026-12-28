import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import {
  DRAIN_CHUNK_ROWS,
  type DrainReply,
  type DrainRequest,
  drainTables,
} from './drain';

const reply = (message: DrainReply) => parentPort?.postMessage(message);

// The write lock is free for as long as each chunk held it, so the main thread
// gets its own writes in.
const pause = (chunkMs: number) =>
  new Promise<void>((r) => setTimeout(r, chunkMs));

async function main() {
  const { path, tables } = workerData as DrainRequest;
  const db = new Database(path, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 30000');
    db.pragma('synchronous = NORMAL');
    reply({ stats: await drainTables(db, tables, DRAIN_CHUNK_ROWS, pause) });
  } finally {
    db.close();
  }
}

main().catch((e) => reply({ error: (e as Error).message }));
