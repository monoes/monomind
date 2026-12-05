/**
 * Which files a directory ingest takes.
 *
 * Split out of document-ingest.ts.
 *
 * @module v1/cli/knowledge/document-walk
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DOC_EXTENSIONS } from '../capabilities/cap-documents.js';
import { judgeDocuments } from './document-exclusion.js';
import { gitIgnoreUnder, isIgnoredByGit, monomindIgnore } from './document-ignore.js';
import { isWithin, realPathOf, resolvesWithin } from './real-path.js';

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.monomind',
  '.claude',
  '.next',
  '__pycache__',
  '.venv',
  'vendor',
]);

/** Reports a tool rewrites on every run. Indexing them piles up versions of
 *  text nobody wrote (#896); `doc ingest <file>` still takes one by name. */
const GENERATED_DOCUMENTS = new Set(['GRAPH_REPORT.md']);

export function isGeneratedDocument(filePath: string): boolean {
  return GENERATED_DOCUMENTS.has(path.basename(filePath));
}

/** Dotfiles and dot-dirs (incl. exFAT `._*` junk, and the generated agent
 *  trees) — except `.monodesign`, whose critique snapshots are markdown worth
 *  surfacing in the Second Brain. */
export function isDotName(name: string): boolean {
  return name.startsWith('.') && name !== '.monodesign';
}

/** Where a walk may lead. */
export interface WalkBounds {
  /** The folder every file taken must really be in, links resolved. The
   *  walked folder when absent. */
  within?: string;
  /** Told of each link left out because it leads outside `within`, and of the
   *  walked folder itself when it does. */
  onOutside?: (filePath: string) => void;
}

/** Every indexable document under `dirPath`, skipping dependency, build and
 *  dot directories, generated reports and ignored files. `dirPath` itself is
 *  read even when git ignores it (document-ignore.ts), unless nobody asked for
 *  this walk: then git ignores what it ignores, apart from what `automatic.named`
 *  keeps (document-exclusion.ts). `onUnreadable` is told of a directory that
 *  cannot be read.
 *
 *  A link is followed only when its real path is inside `bounds.within`; one
 *  back into a folder the walk is already in is not followed again. */
export function walkDocuments(
  dirPath: string,
  automatic?: { named: string[] },
  onUnreadable?: (dir: string) => void,
  bounds?: WalkBounds,
): string[] {
  const files: string[] = [];
  const root = path.resolve(dirPath);
  const ignore = monomindIgnore();
  const gitIgnored = automatic ? () => false : gitIgnoreUnder(root);
  const within = path.resolve(bounds?.within ?? root);
  const bound = realPathOf(within) ?? within;

  function walk(dir: string, depth: number, open: string[]) {
    if (depth > 10) return;
    const real = realPathOf(dir);
    if (real !== null) {
      if (!isWithin(bound, real)) {
        bounds?.onOutside?.(dir);
        return;
      }
      if (open.includes(real)) return;
    }
    const inside = real === null ? open : [...open, real];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onUnreadable?.(dir);
      return;
    }

    for (const entry of entries) {
      if (isDotName(entry.name)) continue;
      const full = path.join(dir, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        const target = realPathOf(full);
        if (target === null) continue;
        if (!isWithin(bound, target)) {
          bounds?.onOutside?.(full);
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.statSync(target);
        } catch {
          continue;
        }
        isDirectory = stat.isDirectory();
        isFile = stat.isFile();
      }
      if (isDirectory ? IGNORE_DIRS.has(entry.name) : !isFile) continue;
      const verdict = ignore.verdict(full, isDirectory);
      if (verdict === 'excluded') continue;
      const ignored = verdict !== 'included' && gitIgnored(full, isDirectory);
      if (isDirectory) {
        if (!ignored || ignore.mayInclude(full)) walk(full, depth + 1, inside);
      } else if (!ignored) {
        const ext = path.extname(entry.name).toLowerCase();
        if (DOC_EXTENSIONS.has(ext) && !isGeneratedDocument(entry.name)) files.push(full);
      }
    }
  }

  walk(root, 0, []);
  if (!automatic) return files;
  const documents = files.map((filePath) => ({ filePath }));
  const { excluded } = judgeDocuments(documents, { under: root, named: automatic.named });
  return files.filter((file) => !excluded.has(file));
}

/** Whether a sweep of `root` would take this one file: what a watcher asks. */
export function isSweptDocument(root: string, filePath: string): boolean {
  if (!resolvesWithin(filePath, root)) return false;
  const parts = path.relative(root, filePath).split(path.sep);
  if (parts.some(isDotName) || parts.slice(0, -1).some((p) => IGNORE_DIRS.has(p))) return false;
  if (isGeneratedDocument(filePath)) return false;
  const verdict = monomindIgnore().verdict(filePath);
  return verdict === 'included' || (verdict !== 'excluded' && !isIgnoredByGit(root, filePath));
}
