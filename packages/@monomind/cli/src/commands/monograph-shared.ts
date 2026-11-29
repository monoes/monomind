/**
 * Monograph CLI Command
 * Knowledge graph for code and documents — build, search, inspect.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.pdf']);
const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '__pycache__',
  '.cache',
  'coverage',
  '.monomind',
  'vendor',
  'target',
]);

export function getDbPath(root: string) {
  return join(root, '.monomind', 'monograph.db');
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

export function walkDocs(dir: string, ignore: string[]): { path: string; ext: string }[] {
  const extraIgnore = new Set(ignore);
  const results: { path: string; ext: string }[] = [];
  function walk(d: string) {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORE_DIRS.has(entry) || extraIgnore.has(entry)) continue;
      const full = join(d, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      const ext = extname(entry).toLowerCase();
      if (DOC_EXTENSIONS.has(ext)) results.push({ path: full, ext });
    }
  }
  walk(dir);
  return results;
}
