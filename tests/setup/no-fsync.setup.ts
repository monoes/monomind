/**
 * Test workers do not wait for the disk.
 *
 * The org document store flushes every body, event and journal line, and SQLite
 * flushes every commit. A test reads its data back from the page cache either
 * way: only a power cut tells the difference, and no test can see one. On a busy
 * disk one flush took up to 1.7 s, so a test file with 1,256 of them (5 s on an
 * idle disk) ran 469 s and its tests timed out.
 *
 * Only the flush is dropped: every write, rename and read still happens. This
 * reaches the test worker alone; a process a test spawns flushes as usual.
 */
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { vi } from 'vitest';

/** Keeps what a caller can observe: a closed or unknown descriptor still throws EBADF. */
export function skipFlush(fd: number): void {
  fs.fstatSync(fd);
}

fs.fsyncSync = skipFlush;
fs.fdatasyncSync = skipFlush;

// node:sqlite, which test fixtures use to write graph databases.
const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
sqlite.DatabaseSync = class NoFlushDatabaseSync extends sqlite.DatabaseSync {
  constructor(...args: ConstructorParameters<typeof import('node:sqlite').DatabaseSync>) {
    super(...args);
    try {
      this.exec('PRAGMA synchronous = OFF');
    } catch {
      // Closed or not a usable database: the caller's own first query reports that.
    }
  }
};

// Named imports from the two builtins see the replacements too.
syncBuiltinESMExports();

type Driver = new (...args: unknown[]) => { pragma(source: string, options?: unknown): unknown };

vi.mock('better-sqlite3', async (importOriginal) => {
  const actual = await importOriginal<{ default: Driver }>();
  class NoFlushDatabase extends actual.default {
    constructor(...args: unknown[]) {
      super(...args);
      try {
        super.pragma('synchronous = OFF');
      } catch {
        // Not a usable database: the caller's own first query reports that.
      }
    }

    override pragma(source: string, options?: unknown): unknown {
      const setsSync = /^\s*synchronous\s*=/i.test(source);
      return super.pragma(setsSync ? 'synchronous = OFF' : source, options);
    }
  }
  return { ...actual, default: NoFlushDatabase };
});
