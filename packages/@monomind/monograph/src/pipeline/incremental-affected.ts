import { dirname, extname } from 'node:path';
import type { MonographDb } from '../storage/db.js';
import { readAllMerkleUnresolvedSpecs } from './merkle.js';
import { buildWorkspacePackageMap, resolveModuleSpecifier } from './phases/module-resolution.js';
import type { UntracedImports } from './phases/untraced-imports.js';

const SAME_PKG_EXTS = new Set([
  '.go',
  '.java',
  '.cs',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cc',
  '.cxx',
  '.hh',
]);

const JS_EXT = /\.(d\.)?[mc]?[tj]sx?$/;

/** Existing modules an added one competes with: `m.ts`, `m.js` and `m/index.*`. */
function shadowedBy(added: string[], currentFiles: ReadonlySet<string>): string[] {
  const moduleOf = (rel: string) => rel.replace(JS_EXT, '').replace(/\/index$/, '');
  const taken = new Set(added.filter((rel) => JS_EXT.test(rel)).map(moduleOf));
  if (taken.size === 0) return [];
  const addedSet = new Set(added);
  return [...currentFiles].filter(
    (rel) => !addedSet.has(rel) && JS_EXT.test(rel) && taken.has(moduleOf(rel)),
  );
}

/**
 * Compute the 1-hop reverse importers & callers of `changedFiles` BEFORE any
 * rows are deleted from SQLite. Also follows transitive `RE_EXPORTS` barrels,
 * same-package siblings for Go/Java/C/C++/C#, and previously-unresolved specs
 * that now match an `added` file.
 */
export function findAffectedFiles(
  db: MonographDb,
  repoPath: string,
  added: string[],
  modified: string[],
  deleted: string[],
  currentFiles: ReadonlySet<string>,
): { changedFiles: Set<string>; reverseDependents: Set<string>; relinkFiles: Set<string> } {
  const changedFiles = new Set<string>([...added, ...modified, ...deleted]);
  const reverseDependents = new Set<string>();

  const queryReverse = (targets: string[]): Array<{ file_path: string; relation: string }> => {
    if (targets.length === 0) return [];
    const results: Array<{ file_path: string; relation: string }> = [];
    const BATCH = 100;
    for (let i = 0; i < targets.length; i += BATCH) {
      const chunk = targets.slice(i, i + BATCH);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT DISTINCT s.file_path, e.relation
           FROM edges e
           JOIN nodes t ON t.id = e.target_id
           JOIN nodes s ON s.id = e.source_id
           WHERE t.file_path IN (${placeholders})
             AND s.file_path IS NOT NULL
             AND s.label NOT IN ('Document', 'Section', 'Process', 'Agent', 'Skill', 'Concept')
             AND e.relation IN ('IMPORTS', 'RE_EXPORTS', 'CALLS', 'REFERENCES', 'EXTENDS', 'IMPLEMENTS', 'HANDLES_ROUTE', 'HANDLES_TOOL')`,
        )
        .all(...chunk) as Array<{ file_path: string; relation: string }>;
      results.push(...rows);
    }
    return results;
  };

  const addDependent = (rel: string): void => {
    if (!changedFiles.has(rel) && currentFiles.has(rel)) reverseDependents.add(rel);
  };

  // Seed: direct 1-hop reverse importers & callers of changed files, and of the
  // files an added one may now be resolved instead of.
  const initialTargets = [...modified, ...deleted, ...shadowedBy(added, currentFiles)];
  const barrels = new Set<string>();
  for (const row of queryReverse(initialTargets)) {
    addDependent(row.file_path);
    if (row.relation === 'RE_EXPORTS') barrels.add(row.file_path);
  }

  // Follow transitive RE_EXPORTS barrels and include their 1-hop importers/callers.
  const visitedBarrels = new Set<string>(changedFiles);
  const barrelQueue = [...barrels];
  while (barrelQueue.length > 0) {
    const barrel = barrelQueue.shift()!;
    if (visitedBarrels.has(barrel)) continue;
    visitedBarrels.add(barrel);
    for (const row of queryReverse([barrel])) {
      addDependent(row.file_path);
      if (row.relation === 'RE_EXPORTS' && !visitedBarrels.has(row.file_path)) {
        barrelQueue.push(row.file_path);
      }
    }
  }

  // Same-directory siblings for package-scoped languages (Go, Java, C#, C/C++).
  const pkgDirs = new Set<string>();
  for (const rel of changedFiles) {
    if (SAME_PKG_EXTS.has(extname(rel).toLowerCase())) pkgDirs.add(dirname(rel));
  }
  if (pkgDirs.size > 0) {
    for (const rel of currentFiles) {
      if (SAME_PKG_EXTS.has(extname(rel).toLowerCase()) && pkgDirs.has(dirname(rel))) {
        addDependent(rel);
      }
    }
  }

  // Previously-unresolved specifiers that now resolve to an added file.
  if (added.length > 0) {
    const addedSet = new Set(added);
    const knownFiles = new Set<string>(currentFiles);
    const workspaceMap = buildWorkspacePackageMap(repoPath);
    const unresolved = readAllMerkleUnresolvedSpecs(db);
    const newlyResolvedBarrels: string[] = [];
    for (const entry of unresolved) {
      if (changedFiles.has(entry.path) || !currentFiles.has(entry.path)) continue;
      for (const spec of entry.specs) {
        const resolved = resolveModuleSpecifier(
          entry.path,
          spec,
          repoPath,
          knownFiles,
          workspaceMap,
        );
        if (resolved && addedSet.has(resolved)) {
          addDependent(entry.path);
          newlyResolvedBarrels.push(entry.path);
          break;
        }
      }
    }
    if (newlyResolvedBarrels.length > 0) {
      for (const row of queryReverse(newlyResolvedBarrels)) addDependent(row.file_path);
    }
  }

  const relinkFiles = new Set<string>([...added, ...modified, ...reverseDependents]);
  return { changedFiles, reverseDependents, relinkFiles };
}

/**
 * Strip `relinkFiles` from `properties.untracedImporters` across all nodes in DB
 * so stale untraced-importer entries cannot linger after a file edits or drops an import.
 */
export function stripUntracedImporters(db: MonographDb, relinkFiles: ReadonlySet<string>): void {
  if (relinkFiles.size === 0) return;
  const rows = db
    .prepare(
      `SELECT id, properties FROM nodes
       WHERE properties IS NOT NULL AND instr(properties, 'untracedImporters') > 0`,
    )
    .all() as Array<{ id: string; properties: string }>;
  const update = db.prepare('UPDATE nodes SET properties = ? WHERE id = ?');
  for (const row of rows) {
    let props: Record<string, unknown>;
    try {
      props = JSON.parse(row.properties) as Record<string, unknown>;
    } catch {
      continue;
    }
    const list = props.untracedImporters;
    if (!Array.isArray(list)) continue;
    const filtered = list.filter((f) => typeof f === 'string' && !relinkFiles.has(f));
    if (filtered.length === list.length) continue;
    if (filtered.length > 0) {
      props.untracedImporters = filtered;
      update.run(JSON.stringify(props), row.id);
    } else {
      delete props.untracedImporters;
      update.run(Object.keys(props).length > 0 ? JSON.stringify(props) : null, row.id);
    }
  }
}

/**
 * Merge newly-collected `untracedImporters` for `relinkFiles` with any surviving
 * unchanged importers already stored on target nodes.
 */
export function mergeUntracedImporters(db: MonographDb, untraced: UntracedImports): void {
  const collected = (untraced as unknown as { importers?: Map<string, Set<string>> }).importers;
  if (!collected || collected.size === 0) return;
  const read = db.prepare('SELECT properties FROM nodes WHERE id = ?');
  const write = db.prepare('UPDATE nodes SET properties = ? WHERE id = ?');
  for (const [nodeId, addedFiles] of collected) {
    const row = read.get(nodeId) as { properties: string | null } | undefined;
    if (!row) continue;
    let props: Record<string, unknown> = {};
    if (row.properties) {
      try {
        props = JSON.parse(row.properties) as Record<string, unknown>;
      } catch {
        props = {};
      }
    }
    const existing = Array.isArray(props.untracedImporters)
      ? (props.untracedImporters as string[])
      : [];
    props.untracedImporters = [...new Set([...existing, ...addedFiles])].sort();
    write.run(JSON.stringify(props), nodeId);
  }
}
