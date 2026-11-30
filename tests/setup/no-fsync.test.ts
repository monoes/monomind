// no-fsync.setup.ts is in force: a worker never waits for the disk, from node:fs or from SQLite.

import { fsyncSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

describe('test workers do not flush to disk', () => {
  it('replaces fsyncSync for named imports and still refuses a bad descriptor', () => {
    expect(fsyncSync.name).toBe('skipFlush');
    expect(() => fsyncSync(-1)).toThrow();
  });

  it('opens node:sqlite connections at synchronous = OFF', () => {
    const load = createRequire(import.meta.url);
    const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    expect(db.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 0 });
    db.close();
  });

  it('keeps every better-sqlite3 connection at synchronous = OFF, whatever the product sets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'no-fsync-'));
    try {
      const db = new Database(join(dir, 'a.db'));
      expect(db.pragma('synchronous', { simple: true })).toBe(0);
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      expect(db.pragma('synchronous', { simple: true })).toBe(0);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
