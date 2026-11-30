/**
 * Several processes opening one new memory.db at the same moment (CLI hooks and
 * the MCP server). SQLite answers SQLITE_BUSY at once, without the busy timeout,
 * to the WAL switch while another connection holds the write lock.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BetterSqliteDriver } from './sql-driver.js';
import { SQLiteBackend } from './sqlite-backend.js';

describe('SQLiteBackend opening a database another opener holds', () => {
  let dir: string;
  let holder: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mem-open-'));
    holder = new Database(join(dir, 'memory.db'));
    holder.exec('BEGIN IMMEDIATE'); // mid-setup, the database not yet in WAL mode
  });

  afterEach(() => {
    vi.restoreAllMocks();
    holder.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Records each refused pragma; the other opener finishes after the first one. */
  function releaseOnRefusal(): string[] {
    const refused: string[] = [];
    const pragma = Database.prototype.pragma;
    vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
      this: Database.Database,
      source,
      options,
    ) {
      try {
        return pragma.call(this, source, options);
      } catch (error) {
        refused.push((error as { code: string }).code);
        if (holder.inTransaction) holder.exec('ROLLBACK');
        throw error;
      }
    });
    return refused;
  }

  const backend = (busyTimeoutMs: number) =>
    new SQLiteBackend({ databasePath: join(dir, 'memory.db'), busyTimeoutMs });

  it('retries the WAL switch within the busy timeout', async () => {
    const refused = releaseOnRefusal();
    const opened = backend(5000);
    await opened.initialize();
    expect(refused).toEqual(['SQLITE_BUSY']);
    await opened.shutdown();
  });

  it('still fails at once without a busy timeout', async () => {
    releaseOnRefusal();
    await expect(backend(0).initialize()).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
  });

  // A transaction that read first and only then asked for the write lock failed
  // at once if another process had committed meanwhile (schema migrations did).
  it('takes the write lock when a transaction starts', () => {
    holder.exec('ROLLBACK');
    holder.pragma('journal_mode = WAL');
    holder.exec('CREATE TABLE t (x INTEGER)');
    const db = new Database(join(dir, 'memory.db'));
    const driver = new BetterSqliteDriver(db as never);
    const other = new Database(join(dir, 'memory.db'), { timeout: 0 });
    driver.transaction(() => {
      driver.get('SELECT COUNT(*) AS n FROM t');
      expect(() => other.exec('INSERT INTO t VALUES (1)')).toThrow(/locked/);
      driver.run('INSERT INTO t VALUES (2)');
    });
    expect(driver.all('SELECT x FROM t')).toEqual([{ x: 2 }]);
    other.close();
    db.close();
  });
});
