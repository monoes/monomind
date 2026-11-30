/**
 * Two processes using one database. Each case puts the other process at the
 * exact point where this one used to lose a write, so the outcome does not
 * depend on timing luck:
 *
 *  - a write transaction that reads before it writes must take the write lock up
 *    front: a deferred one fails at once with SQLITE_BUSY_SNAPSHOT ("database is
 *    locked") when another process commits in between, whatever the busy timeout;
 *  - switching a new database to WAL fails at once, not after the busy timeout,
 *    while another process holds its write lock;
 *  - redefining the FTS5 triggers on open must be atomic, or a row written in
 *    between is missing from keyword search.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { BetterSqliteDriver, type SqlDriver } from './sql-driver.js';
import { SQLiteBackend } from './sqlite-backend.js';
import { createDefaultEntry } from './types.js';

const ROOT = mkdtempSync(join(tmpdir(), 'mm-concurrent-writes-'));
const SQLITE = createRequire(import.meta.url).resolve('better-sqlite3');

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** The other process: signals `ready`, waits for `go`, runs one statement. */
const WRITER = `
const [sqlite, file, dir, sql] = process.argv.slice(1);
const fs = require('node:fs');
const at = (name) => require('node:path').join(dir, name);
const db = new (require(sqlite))(file);
db.pragma('busy_timeout = 20000');
const statement = db.prepare(sql);
fs.writeFileSync(at('ready'), '');
const wait = () => {
  if (!fs.existsSync(at('go'))) return setTimeout(wait, 5);
  fs.writeFileSync(at('writing'), '');
  statement.run();
  fs.writeFileSync(at('done'), '');
  db.close();
};
wait();
`;

/** The other process: holds a write transaction until `go`. It commits without
 *  flushing, because on a loaded disk one flush has outlasted the busy timeout. */
const HOLDER = `
const [sqlite, file, dir] = process.argv.slice(1);
const fs = require('node:fs');
const at = (name) => require('node:path').join(dir, name);
const db = new (require(sqlite))(file);
db.pragma('synchronous = OFF');
db.exec('BEGIN IMMEDIATE');
fs.writeFileSync(at('ready'), '');
const wait = () => {
  if (!fs.existsSync(dir)) process.exit(1);
  if (!fs.existsSync(at('go'))) return setTimeout(wait, 5);
  db.exec('COMMIT');
  db.close();
  fs.writeFileSync(at('done'), '');
};
wait();
`;

async function otherProcess(script: string, dir: string, ...args: string[]) {
  const child = spawn(
    process.execPath,
    ['-e', script, SQLITE, join(dir, 'memory.db'), dir, ...args],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise<string>((resolve) =>
    child.on('close', (code) => resolve(code === 0 ? 'ok' : `exit ${code}: ${stderr}`)),
  );
  await expect.poll(() => existsSync(join(dir, 'ready')), { timeout: 20000 }).toBe(true);
  return exited;
}

/** Block this thread (the caller is synchronous) until `done` or timeout. */
function blockUntil(done: () => boolean, timeoutMs: number): void {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + timeoutMs;
  while (!done() && Date.now() < end) Atomics.wait(cell, 0, 0, 5);
}

/** Let the writer go now. It commits at once if nothing holds the write lock;
 *  otherwise it is still waiting when this returns. */
function releaseWriter(dir: string): void {
  writeFileSync(join(dir, 'go'), '');
  blockUntil(() => existsSync(join(dir, 'writing')), 20000);
  blockUntil(() => existsSync(join(dir, 'done')), 1000);
}

/** Have the holder commit when the opener is first refused, before it can try
 *  again. The time that takes is not counted against the opener's busy timeout,
 *  so neither process has to be quick. Returns the refused statements. */
function releaseHolderOnRefusal(dir: string): string[] {
  const refused: string[] = [];
  const now = Date.now.bind(Date);
  let paused = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now() - paused);
  const pragma = Database.prototype.pragma;
  vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
    this: Database.Database,
    source,
    options,
  ) {
    try {
      return pragma.call(this, source, options);
    } catch (error) {
      refused.push(`${source}: ${(error as { code?: string }).code}`);
      const start = now();
      writeFileSync(join(dir, 'go'), '');
      blockUntil(() => existsSync(join(dir, 'done')), 20000);
      paused += now() - start;
      throw error;
    }
  });
  return refused;
}

async function open(dir: string) {
  const backend = new SQLiteBackend({
    databasePath: join(dir, 'memory.db'),
    walMode: true,
    busyTimeoutMs: 5000,
  });
  await backend.initialize();
  return { backend, driver: (backend as unknown as { driver: SqlDriver }).driver };
}

const newDir = () => mkdtempSync(join(ROOT, 'case-'));

describe('two processes using one database', () => {
  it('stores while the other commits between its read and its write', async () => {
    const dir = newDir();
    const { backend, driver } = await open(dir);
    driver.exec('CREATE TABLE other_writer (x INTEGER)');
    const other = otherProcess(WRITER, dir, 'INSERT INTO other_writer (x) VALUES (1)');
    await expect.poll(() => existsSync(join(dir, 'ready')), { timeout: 20000 }).toBe(true);

    // store() reads the entry's existing vector before writing the row.
    const get = driver.get.bind(driver);
    let interrupted = false;
    driver.get = (sql, params) => {
      const row = get(sql, params);
      if (!interrupted && sql.includes('FROM memory_embeddings')) {
        interrupted = true;
        releaseWriter(dir);
      }
      return row;
    };

    await backend.store(createDefaultEntry({ key: 'mine', content: 'my write' }));

    expect(interrupted).toBe(true);
    expect(await other).toBe('ok');
    expect((await backend.getByKey('default', 'mine'))?.content).toBe('my write');
    expect(driver.get('SELECT COUNT(*) AS n FROM other_writer')?.n).toBe(1);
    await backend.shutdown();
  }, 60000);

  it('opens a database not yet in WAL mode while the other is writing to it', async () => {
    const dir = newDir();
    const exited = otherProcess(HOLDER, dir);
    await expect.poll(() => existsSync(join(dir, 'ready')), { timeout: 20000 }).toBe(true);

    const refused = releaseHolderOnRefusal(dir);

    const { backend, driver } = await open(dir);
    vi.restoreAllMocks();

    expect(refused).toEqual(['journal_mode = WAL: SQLITE_BUSY']);
    expect(driver.pragma('journal_mode')).toBe('wal');
    expect(await exited).toBe('ok');
    await backend.shutdown();
  }, 60000);

  it('keeps a row written while the triggers are redefined in the keyword index', async () => {
    const dir = newDir();
    await (await open(dir)).backend.shutdown();
    const other = otherProcess(
      WRITER,
      dir,
      `INSERT INTO memory_entries (id, key, content, type, namespace, tags, metadata,
         access_level, created_at, updated_at, "references", last_accessed_at)
       VALUES ('theirs', 'theirs', 'zebra', 'semantic', 'default', '[]', '{}',
         'private', 1, 1, '[]', 1)`,
    );
    await expect.poll(() => existsSync(join(dir, 'ready')), { timeout: 20000 }).toBe(true);

    const exec = BetterSqliteDriver.prototype.exec;
    let interrupted = false;
    const spy = vi.spyOn(BetterSqliteDriver.prototype, 'exec').mockImplementation(function (
      this: BetterSqliteDriver,
      sql: string,
    ) {
      if (!interrupted && sql.includes('CREATE TRIGGER memory_entries_fts_ai')) {
        interrupted = true;
        // The block's first statement, run alone so the writer can follow it.
        exec.call(this, 'DROP TRIGGER IF EXISTS memory_entries_fts_ai');
        releaseWriter(dir);
      }
      exec.call(this, sql);
    });
    const { backend, driver } = await open(dir);
    spy.mockRestore();

    expect(interrupted).toBe(true);
    expect(await other).toBe('ok');
    expect(
      driver.all("SELECT entry_id FROM memory_entries_fts WHERE content MATCH 'zebra'"),
    ).toEqual([{ entry_id: 'theirs' }]);
    await backend.shutdown();
  }, 60000);
});
