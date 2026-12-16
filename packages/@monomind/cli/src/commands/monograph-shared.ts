/**
 * Monograph CLI Command
 * Knowledge graph for code and documents — build, search, inspect.
 */

import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { monomindDir } from '../utils/setup-dir.mjs';

export function getDbPath(root: string) {
  return join(monomindDir(root), 'monograph.db');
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

/** The documents a build of `dir` would read, under the indexer's own ignore rules. */
export async function walkDocs(
  dir: string,
  ignore: string[],
): Promise<{ path: string; ext: string }[]> {
  const { listDocumentFiles } = await import('@monoes/monograph');
  return listDocumentFiles(dir, ignore).map((path) => ({ path, ext: extname(path).toLowerCase() }));
}
