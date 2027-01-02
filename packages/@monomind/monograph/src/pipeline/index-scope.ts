import type { MonographDb } from '../storage/db.js';

/**
 * The source-selection domain a graph was built with. `code` is what a
 * `codeOnly: true` scan looks at (files with a parseable code extension);
 * `all` additionally covers documents, markdown, config and other text files.
 *
 * The scope is persisted with the index so a later refresh reuses it instead of
 * silently changing coverage. A build holds exactly what its scope covers.
 */
export type IndexScope = 'code' | 'all';

const INDEX_SCOPE_KEY = 'source_scope';

export function scopeForOptions(codeOnly: boolean): IndexScope {
  return codeOnly ? 'code' : 'all';
}

/** The scope the stored graph was last built with, or null if never recorded. */
export function readIndexScope(db: MonographDb): IndexScope | null {
  try {
    const row = db.prepare('SELECT value FROM index_meta WHERE key = ?').get(INDEX_SCOPE_KEY) as
      | { value: string }
      | undefined;
    if (row?.value === 'code' || row?.value === 'all') return row.value;
    return null;
  } catch {
    return null;
  }
}

const TOOL_ASSETS_KEY = 'tool_assets';

/** Whether the project opted in to indexing tool-managed assets, or null if never recorded. */
export function readToolAssets(db: MonographDb): boolean | null {
  try {
    const row = db.prepare('SELECT value FROM index_meta WHERE key = ?').get(TOOL_ASSETS_KEY) as
      | { value: string }
      | undefined;
    return row ? row.value === '1' : null;
  } catch {
    return null;
  }
}

export function writeToolAssets(db: MonographDb, on: boolean): void {
  db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)').run(
    TOOL_ASSETS_KEY,
    on ? '1' : '0',
  );
}

const COMPILER_RESOLUTION_KEY = 'compiler_resolution';

/** Whether the project opted in to TypeScript compiler resolution, or null if never recorded. */
export function readCompilerResolution(db: MonographDb): boolean | null {
  try {
    const row = db
      .prepare('SELECT value FROM index_meta WHERE key = ?')
      .get(COMPILER_RESOLUTION_KEY) as { value: string } | undefined;
    return row ? row.value === '1' : null;
  } catch {
    return null;
  }
}

export function writeCompilerResolution(db: MonographDb, on: boolean): void {
  db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)').run(
    COMPILER_RESOLUTION_KEY,
    on ? '1' : '0',
  );
}

export function writeIndexScope(db: MonographDb, scope: IndexScope): void {
  db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)').run(INDEX_SCOPE_KEY, scope);
}
