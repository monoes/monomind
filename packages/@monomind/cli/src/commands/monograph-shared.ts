/**
 * Monograph CLI Command
 * Knowledge graph for code and documents — build, search, inspect.
 */

import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { resolveIndex, sharedIndexNotice } from '../mcp-tools/monograph/index-location.js';
import { monomindDir } from '../utils/setup-dir.mjs';

export function getDbPath(root: string) {
  return join(monomindDir(root), 'monograph.db');
}

/**
 * The index the read commands (stats, search) answer from: the one the MCP read
 * tools use, so inside a linked git worktree without an index of its own it is
 * the main checkout's (#879). `notice` says so; null when the index is `root`'s own.
 */
export async function resolveReadIndex(
  root: string,
): Promise<{ dbPath: string; notice: string | null } | null> {
  const location = await resolveIndex(root);
  if (!location) return null;
  return {
    dbPath: location.dbPath,
    notice: location.shared ? await sharedIndexNotice(root, location) : null,
  };
}

/** The scope the index under `root` was last built with; null when there is none to read. */
export async function readStoredScope(root: string): Promise<string | null> {
  const dbPath = getDbPath(root);
  if (!existsSync(dbPath)) return null;
  try {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const db = openDb(dbPath, { fileMustExist: true });
    try {
      const row = db.prepare("SELECT value FROM index_meta WHERE key = 'source_scope'").get() as
        | { value: string }
        | undefined;
      return row?.value ?? null;
    } finally {
      closeDb(db);
    }
  } catch {
    return null; // unreadable: the build reports why
  }
}

/** Whether the index under `root` opted in to TypeScript compiler resolution, or null. */
export async function readStoredCompilerResolution(root: string): Promise<boolean | null> {
  const dbPath = getDbPath(root);
  if (!existsSync(dbPath)) return null;
  try {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const db = openDb(dbPath, { fileMustExist: true });
    try {
      const row = db
        .prepare("SELECT value FROM index_meta WHERE key = 'compiler_resolution'")
        .get() as { value: string } | undefined;
      return row ? row.value === '1' : null;
    } finally {
      closeDb(db);
    }
  } catch {
    return null;
  }
}

/** The documents a build of `dir` would read, under the indexer's own ignore rules. */
export async function walkDocs(
  dir: string,
  ignore: string[],
): Promise<{ path: string; ext: string }[]> {
  const { listDocumentFiles } = await import('@monoes/monograph');
  return listDocumentFiles(dir, ignore).map((path) => ({ path, ext: extname(path).toLowerCase() }));
}
