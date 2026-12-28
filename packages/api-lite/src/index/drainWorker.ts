import { once } from 'node:events';
import { type MessagePort, parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import {
  type AroundDrop,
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

const aroundDrop: AroundDrop = async (drop) => {
  const held = once(parentPort as MessagePort, 'message');
  reply({ hold: true });
  await held;
  try {
    drop();
  } finally {
    reply({ hold: false });
  }
};

async function main() {
  const { path, tables } = workerData as DrainRequest;
  const db = new Database(path, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 30000');
    db.pragma('synchronous = NORMAL');
    reply({
      stats: await drainTables(db, tables, DRAIN_CHUNK_ROWS, pause, aroundDrop),
    });
  } finally {
    db.close();
  }
}

main().catch((e) => reply({ error: (e as Error).message }));
