import { readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { MonographDb } from '../../storage/db.js';
import { isWithinScope, scopeForOptions } from '../index-scope.js';
import type { PipelinePhase } from '../types.js';
import type { ParseOutput } from './parse.js';
import type { ScanOutput } from './scan.js';

export interface StaleSweepOutput {
  removedFiles: string[];
}

/** True only when the path is certainly gone; EACCES and the like prove nothing. */
function isMissing(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/** `split('\n').length` of the file, or null when it cannot be read. */
function lineCount(path: string): number | null {
  try {
    const content = readFileSync(path);
    let lines = 1;
    for (let i = content.indexOf(10); i !== -1; i = content.indexOf(10, i + 1)) lines++;
    return lines;
  } catch {
    return null;
  }
}

/**
 * Ids of rows that start past the end of their file. Only rows this build's parse
 * did not produce can be left over, so unchanged files are not read again. PDF
 * chunks are skipped: their `start_line` is a character offset.
 */
function findRowsPastEnd(db: MonographDb, repoPath: string, extracted: Set<string>): string[] {
  const rows = db
    .prepare(
      'SELECT id, file_path, start_line FROM nodes WHERE file_path IS NOT NULL AND start_line > 1',
    )
    .all() as { id: string; file_path: string; start_line: number }[];
  const counts = new Map<string, number | null>();
  return rows
    .filter((r) => {
      if (extracted.has(r.id) || extname(r.file_path).toLowerCase() === '.pdf') return false;
      let count = counts.get(r.file_path);
      if (count === undefined) {
        count = lineCount(resolve(repoPath, r.file_path));
        counts.set(r.file_path, count);
      }
      return count !== null && r.start_line > count;
    })
    .map((r) => r.id);
}

/**
 * Drop rows for files that were renamed/deleted since the last build, and rows
 * that start past the end of a file that has since shrunk.
 *
 * This MUST run unconditionally — even when every remaining file cache-hit
 * (`ctx.allFilesCached`), a file may have been deleted from disk between builds,
 * which produces zero cache misses but still leaves ghost rows in the DB unless
 * the DB's known file set is compared against the current on-disk set. It also
 * MUST run before the derived phases (communities, processes): they re-derive from
 * the DB, so sweeping afterwards leaves them describing symbols that no longer exist.
 *
 * A file's absence from the scan only counts inside the current build's source
 * domain. A narrowed build never looked at files outside its domain, so their
 * absence from the scan says nothing about whether they still exist — deleting
 * those rows is how a code-only refresh used to erase every Document node in the
 * graph. Outside the domain the disk decides: only a file that is really gone is
 * swept.
 *
 * Rows past the end of their file are left by an interrupted build (the parse
 * cache is already written, so nothing purges them) or by a file that outgrew the
 * size limit. They are dropped in every scope (#870).
 */
export const staleSweepPhase: PipelinePhase<StaleSweepOutput> = {
  name: 'stale-sweep',
  deps: ['scan', 'parse'],
  async execute(ctx, deps) {
    const { filePaths } = deps.get('scan') as ScanOutput;
    const db = ctx.db;
    const scope = scopeForOptions(ctx.options.codeOnly);

    const liveFiles = new Set(filePaths.map((f) => resolve(f)));
    const staleFiles = (
      db.prepare('SELECT DISTINCT file_path FROM nodes WHERE file_path IS NOT NULL').all() as {
        file_path: string;
      }[]
    )
      .map((r) => r.file_path)
      .filter((f) => {
        const abs = resolve(ctx.repoPath, f);
        return !liveFiles.has(abs) && (isWithinScope(f, scope) || isMissing(abs));
      });

    if (staleFiles.length > 0) {
      const deleteStale = db.transaction((files: string[]) => {
        const deleteEdges = db.prepare(`
          DELETE FROM edges WHERE source_id IN (SELECT id FROM nodes WHERE file_path = ?)
             OR target_id IN (SELECT id FROM nodes WHERE file_path = ?)
        `);
        const deleteNodesStmt = db.prepare('DELETE FROM nodes WHERE file_path = ?');
        for (const f of files) {
          deleteEdges.run(f, f);
          deleteNodesStmt.run(f);
        }
      });
      deleteStale(staleFiles);
    }

    const { symbolNodes } = deps.get('parse') as ParseOutput;
    const pastEnd = findRowsPastEnd(db, ctx.repoPath, new Set(symbolNodes.map((n) => n.id)));
    if (pastEnd.length > 0) {
      const deleteRows = db.transaction((ids: string[]) => {
        const deleteEdges = db.prepare('DELETE FROM edges WHERE source_id = ? OR target_id = ?');
        const deleteNode = db.prepare('DELETE FROM nodes WHERE id = ?');
        for (const id of ids) {
          deleteEdges.run(id, id);
          deleteNode.run(id);
        }
      });
      deleteRows(pastEnd);
    }

    // The graph changed even though no file was re-parsed, so the derived
    // analyses (communities, processes) must be recomputed.
    if (staleFiles.length > 0 || pastEnd.length > 0) ctx.allFilesCached = false;

    return { removedFiles: staleFiles };
  },
};
