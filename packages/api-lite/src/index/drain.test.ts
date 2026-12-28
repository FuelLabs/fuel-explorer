import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drainInWorker } from './drain';

describe('drainInWorker', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'drain-'));
    path = join(dir, 'index.db');
    const db = new Database(path);
    db.pragma('journal_mode = WAL');
    db.exec(
      'CREATE TABLE t(a INTEGER PRIMARY KEY, b INTEGER) WITHOUT ROWID; CREATE INDEX t_b ON t(b); INSERT INTO t VALUES (1, 1), (2, 2);',
    );
    db.close();
  });
  afterEach(() => rmSync(dir, { recursive: true }));

  it('asks for writes to stop before it drops an index, and releases them after', async () => {
    const db = new Database(path);
    const indexes = () =>
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all()
        .length;
    const seen: [boolean, number][] = [];
    const { done } = drainInWorker(
      { path, tables: [{ name: 't', key: 'a' }] },
      (held) => seen.push([held, indexes()]),
    );
    expect((await done).rows).toBe(2);
    db.close();
    expect(seen).toEqual([
      [true, 1],
      [false, 0],
    ]);
  }, 30_000);

  it('rejects when a table is missing', async () => {
    const { done } = drainInWorker(
      { path, tables: [{ name: 'nope', key: 'a' }] },
      () => {},
    );
    await expect(done).rejects.toThrow('no such table');
  }, 30_000);
});
