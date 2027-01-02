/**
 * Whether a memory store file can be used, what to say when it cannot, and how
 * to recover it. A damaged `memory.db` must never read as an empty one, and
 * nothing here (or in a caller) deletes or rewrites it.
 *
 * Inspection changes nothing in the store's directory (`doctor --read-only`):
 * a store nobody has open is examined through a temporary copy, since even a
 * read-only connection would create its -shm and -wal files.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkNodeEngineFloor, formatNodeVersionMessage } from '../utils/node-version.mjs';

export interface StoreHealth {
  path: string;
  /** `unchecked`: the file is there but could not be examined now. */
  state: 'absent' | 'ok' | 'damaged' | 'unchecked';
  bytes?: number;
  entries?: number;
  /** Content hashes of the document versions the store holds chunks of. */
  documentHashes?: Set<string>;
  reason?: string;
}

interface ReadonlyDb {
  pragma(statement: string): unknown;
  prepare(sql: string): { get(): unknown; all(): unknown[] };
  close(): void;
}
type DriverConstructor = new (file: string, options: Record<string, unknown>) => ReadonlyDb;

/** better-sqlite3 from this install, resolved as `@monoes/memory` would. */
function loadDriver(): DriverConstructor | null {
  const here = createRequire(import.meta.url);
  try {
    return here('better-sqlite3') as DriverConstructor;
  } catch {
    try {
      const url = (import.meta as { resolve?: (s: string) => string }).resolve?.('@monoes/memory');
      return url ? (createRequire(url)('better-sqlite3') as DriverConstructor) : null;
    } catch {
      return null;
    }
  }
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** SQLite saying the file itself is broken. */
export function isDamageError(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  return (
    code.startsWith('SQLITE_CORRUPT') ||
    code === 'SQLITE_NOTADB' ||
    /database disk image is malformed|file is not a database/i.test(reasonOf(error))
  );
}

/** `read` on a file SQLite may open without creating anything beside
 *  `dbFile`: the store itself while another connection holds it open, else a
 *  private copy of it and its write-ahead log. */
function withoutSideFiles<T>(dbFile: string, read: (file: string) => T): T {
  if (fs.existsSync(`${dbFile}-shm`)) return read(dbFile);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monomind-store-check-'));
  const copy = path.join(dir, 'memory.db');
  try {
    fs.copyFileSync(dbFile, copy, fs.constants.COPYFILE_FICLONE);
    if (fs.existsSync(`${dbFile}-wal`)) {
      fs.copyFileSync(`${dbFile}-wal`, `${copy}-wal`, fs.constants.COPYFILE_FICLONE);
    }
    return read(copy);
  } finally {
    for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name));
    fs.rmdirSync(dir);
  }
}

function examine(Driver: DriverConstructor, file: string) {
  const db = new Driver(file, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 2000');
    const check = db.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown>;
    const verdict = String(Object.values(check)[0]);
    if (verdict !== 'ok') return { state: 'damaged' as const, reason: verdict };
    const hasEntries = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries'")
      .get();
    let entries = 0;
    const documentHashes = new Set<string>();
    if (hasEntries) {
      const count = db.prepare('SELECT COUNT(*) AS n FROM memory_entries').get() as { n: number };
      entries = count.n;
      // Chunk keys are `doc:<contentHash>:<index>`.
      const rows = db
        .prepare(
          "SELECT DISTINCT substr(key, 5, instr(substr(key, 5) || ':', ':') - 1) AS hash " +
            "FROM memory_entries WHERE key >= 'doc:' AND key < 'doc;'",
        )
        .all() as Array<{ hash: string }>;
      for (const row of rows) documentHashes.add(row.hash);
    }
    return { state: 'ok' as const, entries, documentHashes };
  } finally {
    db.close();
  }
}

export function inspectStore(dbFile: string): StoreHealth {
  let bytes: number;
  try {
    bytes = fs.statSync(dbFile).size;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { path: dbFile, state: 'absent' };
    return { path: dbFile, state: 'unchecked', reason: reasonOf(error) };
  }
  const nodeCheck = checkNodeEngineFloor();
  if (!nodeCheck.ok) {
    return {
      path: dbFile,
      state: 'unchecked',
      bytes,
      reason: formatNodeVersionMessage(nodeCheck, 'for better-sqlite3'),
    };
  }
  const Driver = loadDriver();
  if (!Driver) {
    return { path: dbFile, state: 'unchecked', bytes, reason: 'better-sqlite3 is unavailable' };
  }
  try {
    return { path: dbFile, bytes, ...withoutSideFiles(dbFile, (file) => examine(Driver, file)) };
  } catch (error) {
    const code = String((error as { code?: unknown }).code);
    // Busy, or no room for the copy: says nothing about the file.
    const unchecked = code.startsWith('SQLITE_BUSY') || code === 'ENOSPC' || code === 'EDQUOT';
    return {
      path: dbFile,
      state: unchecked ? 'unchecked' : 'damaged',
      bytes,
      reason: reasonOf(error),
    };
  }
}

/** What a command says when the store it needs cannot be used. */
export function storeFailureMessage(dbFile: string, error: unknown): string {
  return (
    `memory store ${dbFile} cannot be used: ${reasonOf(error)}. ` +
    'The file was left as it is and nothing was written anywhere else. ' +
    'Run `monomind doctor -c memory` for how to recover it.'
  );
}

export function recoverySteps(dbFile: string): string {
  return (
    'keep the files. Stop running monomind processes, copy ' +
    `${dbFile} with its -wal and -shm files somewhere safe, then salvage with the SQLite ` +
    `shell: sqlite3 "${dbFile}" .recover | sqlite3 "${dbFile}.recovered". Move the three ` +
    `damaged files aside and rename the .recovered file to memory.db. If nothing can be ` +
    'salvaged, move them aside: the next write starts a new store and `monomind doc ingest` ' +
    're-indexes documents (other memories come back only from a backup or `memory import`)'
  );
}
