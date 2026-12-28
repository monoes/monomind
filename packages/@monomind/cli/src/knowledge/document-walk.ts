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
import { isLink, isWithin, realPathOf, resolvesWithin } from './real-path.js';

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

function hasGitMarker(dir: string): boolean {
  try {
    fs.lstatSync(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

/** Submodule directories declared in `.gitmodules` under `repoRoot` (or its
 *  nearest enclosing git root). Documents inside git submodules stay indexed. */
function submodulePaths(startDir: string, withinDir?: string): Set<string> {
  const paths = new Set<string>();
  const checked = new Set<string>();
  const readFrom = (dir: string) => {
    const resolved = path.resolve(dir);
    if (checked.has(resolved)) return;
    checked.add(resolved);
    let content: string;
    try {
      content = fs.readFileSync(path.join(resolved, '.gitmodules'), 'utf-8');
    } catch {
      return;
    }
    for (const line of content.split(/\r?\n/)) {
      const m = /^\s*path\s*=\s*(.+?)\s*$/.exec(line);
      if (!m) continue;
      const rel = m[1].replace(/^["']|["']$/g, '').trim();
      if (rel) paths.add(path.resolve(resolved, rel));
    }
  };
  readFrom(startDir);
  if (withinDir) readFrom(withinDir);
  return paths;
}

/** Where a walk may lead. */
export interface WalkBounds {
  /** The folder every file taken must really be in, links resolved. The
   *  walked folder when absent. */
  within?: string;
  /** Told of each link the walk does not follow, and of the walked folder
   *  itself when it is not walked for that reason. */
  onSkippedLink?: (filePath: string) => void;
}

/** Every indexable document under `dirPath`, skipping dependency, build and
 *  dot directories, generated reports and ignored files. `dirPath` itself is
 *  read even when git ignores it (document-ignore.ts), unless nobody asked for
 *  this walk: then git ignores what it ignores, apart from what `automatic.named`
 *  keeps (document-exclusion.ts). `onUnreadable` is told of a directory that
 *  cannot be read.
 *
 *  LINKS. A link can lead anywhere, including into a folder this walk leaves
 *  out (a dot folder, `node_modules`, a gitignored one) or out of the project.
 *  So a link to a folder is not followed, and a link to a file is taken only
 *  when that file is inside `bounds.within` and a sweep of it would take the
 *  file itself (`isSweptDocument`). `dirPath` itself is walked when its real
 *  path is inside `bounds.within`, unless nobody asked for this walk and it is
 *  a link. */
export function walkDocuments(
  dirPath: string,
  automatic?: { named: string[] },
  onUnreadable?: (dir: string) => void,
  bounds?: WalkBounds,
): string[] {
  const files: string[] = [];
  const root = path.resolve(dirPath);
  const within = path.resolve(bounds?.within ?? root);
  const rootReal = realPathOf(root);
  if (
    rootReal !== null &&
    (!isWithin(realPathOf(within) ?? within, rootReal) || (automatic && isLink(root)))
  ) {
    bounds?.onSkippedLink?.(root);
    return files;
  }
  const ignore = monomindIgnore();
  const gitIgnored = automatic ? () => false : gitIgnoreUnder(root);
  const submodules = submodulePaths(root, within);
  const named = automatic?.named ?? [];
  const isNamedSubdir = (dir: string) =>
    named.some((n) => n === dir || n.startsWith(`${dir}${path.sep}`));

  function walk(dir: string, depth: number) {
    if (depth > 10) return;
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
      if (entry.isSymbolicLink()) {
        let linkedFile = false;
        try {
          linkedFile = fs.statSync(full).isFile();
        } catch {
          continue;
        }
        if (!linkedFile || !isSweptDocument(within, full)) {
          bounds?.onSkippedLink?.(full);
          continue;
        }
      }
      const isDirectory = entry.isDirectory();
      if (isDirectory ? IGNORE_DIRS.has(entry.name) : !entry.isFile() && !entry.isSymbolicLink())
        continue;
      if (isDirectory && hasGitMarker(full) && !submodules.has(full) && !isNamedSubdir(full))
        continue;
      const verdict = ignore.verdict(full, isDirectory);
      if (verdict === 'excluded') continue;
      const ignored = verdict !== 'included' && gitIgnored(full, isDirectory);
      if (isDirectory) {
        if (!ignored || ignore.mayInclude(full)) walk(full, depth + 1);
      } else if (!ignored) {
        const ext = path.extname(entry.name).toLowerCase();
        if (DOC_EXTENSIONS.has(ext) && !isGeneratedDocument(entry.name)) files.push(full);
      }
    }
  }

  walk(root, 0);
  if (!automatic) return files;
  const documents = files.map((filePath) => ({ filePath }));
  const { excluded } = judgeDocuments(documents, { under: root, named: automatic.named });
  return files.filter((file) => !excluded.has(file));
}

/** Whether a sweep of `root` would take this one file: what a watcher asks. */
export function isSweptDocument(root: string, filePath: string): boolean {
  if (!resolvesWithin(filePath, root)) return false;
  // A link is judged by the file it leads to, which may sit somewhere a sweep
  // leaves out. Real paths on both sides, so they compare.
  if (isLink(filePath)) {
    const realRoot = realPathOf(root);
    const real = realPathOf(filePath);
    return realRoot !== null && real !== null && isSweptDocument(realRoot, real);
  }
  const parts = path.relative(root, filePath).split(path.sep);
  if (parts.some(isDotName) || parts.slice(0, -1).some((p) => IGNORE_DIRS.has(p))) return false;
  if (isGeneratedDocument(filePath)) return false;
  const submodules = submodulePaths(root);
  let ancestor = path.resolve(root);
  for (const seg of parts.slice(0, -1)) {
    ancestor = path.join(ancestor, seg);
    if (hasGitMarker(ancestor) && !submodules.has(ancestor)) return false;
  }
  const verdict = monomindIgnore().verdict(filePath);
  return verdict === 'included' || (verdict !== 'excluded' && !isIgnoredByGit(root, filePath));
}
