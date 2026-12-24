import type { MonographDb } from '../storage/db.js';
import type { MerkleDiff, MerkleDirEntry, MerkleFileEntry, MerkleTree } from './merkle.js';

export const MERKLE_ROOT_KEY = 'merkle_root_hash';

const CREATE_MERKLE_NODES = `
CREATE TABLE IF NOT EXISTS merkle_nodes (
  path TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('dir', 'file')),
  parent_dir TEXT NOT NULL,
  hash TEXT NOT NULL,
  mtime_ms REAL,
  size INTEGER,
  parse_errors TEXT,
  unresolved_specs TEXT
)`;

const CREATE_MERKLE_PARENT_IDX = `
CREATE INDEX IF NOT EXISTS idx_merkle_parent ON merkle_nodes(parent_dir)`;

export function ensureMerkleTable(db: MonographDb): void {
  db.exec(CREATE_MERKLE_NODES);
  db.exec(CREATE_MERKLE_PARENT_IDX);
}

export function merkleHasTree(db: MonographDb): boolean {
  try {
    const row = db.prepare('SELECT value FROM index_meta WHERE key = ?').get(MERKLE_ROOT_KEY) as
      | { value: string }
      | undefined;
    if (!row?.value) return false;
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'merkle_nodes'")
      .get();
    return Boolean(exists);
  } catch {
    return false;
  }
}

export function readMerkleRootHash(db: MonographDb): string | null {
  try {
    const row = db.prepare('SELECT value FROM index_meta WHERE key = ?').get(MERKLE_ROOT_KEY) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

export function readStoredMerkleTree(db: MonographDb): MerkleTree {
  ensureMerkleTable(db);
  const rows = db
    .prepare('SELECT path, kind, parent_dir, hash, mtime_ms, size FROM merkle_nodes')
    .all() as Array<{
    path: string;
    kind: 'dir' | 'file';
    parent_dir: string;
    hash: string;
    mtime_ms: number | null;
    size: number | null;
  }>;

  const files = new Map<string, MerkleFileEntry>();
  const dirs = new Map<string, MerkleDirEntry>();
  const childDirs = new Map<string, string[]>();
  const childFiles = new Map<string, string[]>();

  for (const row of rows) {
    if (row.kind === 'file') {
      files.set(row.path, {
        path: row.path,
        parentDir: row.parent_dir,
        hash: row.hash,
        mtimeMs: row.mtime_ms ?? 0,
        size: row.size ?? 0,
      });
      const list = childFiles.get(row.parent_dir);
      if (list) list.push(row.path);
      else childFiles.set(row.parent_dir, [row.path]);
    } else {
      dirs.set(row.path, {
        path: row.path,
        parentDir: row.parent_dir,
        hash: row.hash,
        childDirs: [],
        childFiles: [],
      });
      if (row.path !== '') {
        const list = childDirs.get(row.parent_dir);
        if (list) list.push(row.path);
        else childDirs.set(row.parent_dir, [row.path]);
      }
    }
  }

  for (const [path, dir] of dirs) {
    dir.childDirs = (childDirs.get(path) ?? []).sort();
    dir.childFiles = (childFiles.get(path) ?? []).sort();
  }

  const rootHash = dirs.get('')?.hash ?? readMerkleRootHash(db) ?? '';
  return { rootHash, files, dirs };
}

export function saveMerkleTree(db: MonographDb, tree: MerkleTree): void {
  ensureMerkleTable(db);
  const insert = db.prepare(`
    INSERT INTO merkle_nodes (path, kind, parent_dir, hash, mtime_ms, size)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const setMeta = db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)');
  db.transaction(() => {
    db.exec('DELETE FROM merkle_nodes');
    for (const dir of tree.dirs.values()) {
      insert.run(dir.path, 'dir', dir.parentDir, dir.hash, null, null);
    }
    for (const file of tree.files.values()) {
      insert.run(file.path, 'file', file.parentDir, file.hash, file.mtimeMs, file.size);
    }
    setMeta.run(MERKLE_ROOT_KEY, tree.rootHash);
  })();
}

/**
 * Incrementally apply a `MerkleDiff` to `merkle_nodes`, touching only removed rows,
 * added/modified file rows, and dirty ancestor directories.
 */
export function applyMerkleDiff(db: MonographDb, diff: MerkleDiff): void {
  ensureMerkleTable(db);
  const del = db.prepare('DELETE FROM merkle_nodes WHERE path = ?');
  const upsertDir = db.prepare(`
    INSERT INTO merkle_nodes (path, kind, parent_dir, hash, mtime_ms, size)
    VALUES (?, 'dir', ?, ?, NULL, NULL)
    ON CONFLICT(path) DO UPDATE SET
      parent_dir = excluded.parent_dir,
      hash = excluded.hash
  `);
  const upsertFile = db.prepare(`
    INSERT INTO merkle_nodes (path, kind, parent_dir, hash, mtime_ms, size)
    VALUES (?, 'file', ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      parent_dir = excluded.parent_dir,
      hash = excluded.hash,
      mtime_ms = excluded.mtime_ms,
      size = excluded.size,
      parse_errors = NULL,
      unresolved_specs = NULL
  `);
  const setMeta = db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)');

  db.transaction(() => {
    for (const rel of diff.deleted) del.run(rel);
    for (const dir of diff.removedDirs) del.run(dir);
    for (const dirPath of diff.dirtyDirs) {
      const dir = diff.tree.dirs.get(dirPath);
      if (dir) upsertDir.run(dir.path, dir.parentDir, dir.hash);
    }
    for (const rel of [...diff.added, ...diff.modified]) {
      const file = diff.tree.files.get(rel);
      if (file) upsertFile.run(file.path, file.parentDir, file.hash, file.mtimeMs, file.size);
    }
    setMeta.run(MERKLE_ROOT_KEY, diff.rootHash);
  })();
}

export function setMerkleParseErrors(db: MonographDb, errorsByFile: Map<string, string[]>): void {
  if (errorsByFile.size === 0) return;
  ensureMerkleTable(db);
  const stmt = db.prepare('UPDATE merkle_nodes SET parse_errors = ? WHERE path = ?');
  db.transaction(() => {
    for (const [rel, errs] of errorsByFile) {
      stmt.run(errs.length > 0 ? JSON.stringify(errs) : null, rel);
    }
  })();
}

export function readAllMerkleParseErrors(db: MonographDb): string[] {
  ensureMerkleTable(db);
  const rows = db
    .prepare('SELECT parse_errors FROM merkle_nodes WHERE parse_errors IS NOT NULL ORDER BY path')
    .all() as Array<{ parse_errors: string }>;
  const out: string[] = [];
  for (const r of rows) {
    try {
      const arr = JSON.parse(r.parse_errors);
      if (Array.isArray(arr)) out.push(...arr.map(String));
    } catch {
      /* ignore malformed */
    }
  }
  return out;
}

export function setMerkleUnresolvedSpecs(
  db: MonographDb,
  specsByFile: Map<string, string[]>,
): void {
  if (specsByFile.size === 0) return;
  ensureMerkleTable(db);
  const stmt = db.prepare('UPDATE merkle_nodes SET unresolved_specs = ? WHERE path = ?');
  db.transaction(() => {
    for (const [rel, specs] of specsByFile) {
      stmt.run(specs.length > 0 ? JSON.stringify(specs) : null, rel);
    }
  })();
}

export function readAllMerkleUnresolvedSpecs(db: MonographDb): Array<{
  path: string;
  specs: string[];
}> {
  ensureMerkleTable(db);
  const rows = db
    .prepare(
      'SELECT path, unresolved_specs FROM merkle_nodes WHERE unresolved_specs IS NOT NULL ORDER BY path',
    )
    .all() as Array<{ path: string; unresolved_specs: string }>;
  const out: Array<{ path: string; specs: string[] }> = [];
  for (const r of rows) {
    try {
      const arr = JSON.parse(r.unresolved_specs);
      if (Array.isArray(arr) && arr.length > 0) {
        out.push({ path: r.path, specs: arr.map(String) });
      }
    } catch {
      /* ignore */
    }
  }
  return out;
}
