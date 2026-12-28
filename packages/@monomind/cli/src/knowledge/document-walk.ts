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
import { judgeDocuments, namedTargets } from './document-exclusion.js';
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

/** Parse a `.git` file's `gitdir: <path>` pointer and return its real path. */
function readGitDirFile(dotGitPath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dotGitPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  let content: string;
  try {
    content = fs.readFileSync(dotGitPath, 'utf-8');
  } catch {
    return null;
  }
  const m = /^\s*gitdir:\s*(.+?)\s*$/m.exec(content);
  if (!m) return null;
  const target = path.resolve(path.dirname(dotGitPath), m[1]);
  return realPathOf(target) ?? target;
}

/** Repo root and real path of `<common git dir>/worktrees` for the repository
 *  containing `startDir` (reads `.git` / `commondir` files only, never spawns
 *  `git`). */
function projectRepoInfo(startDir: string): { repoRoot: string; worktreesDir: string } | null {
  let dir = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(dir, '.git');
    try {
      const stat = fs.lstatSync(dotGit);
      let common: string | null = null;
      if (stat.isDirectory()) {
        common = realPathOf(dotGit) ?? dotGit;
      } else if (stat.isFile()) {
        const gitDir = readGitDirFile(dotGit);
        if (gitDir) {
          try {
            const raw = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf-8').trim();
            if (raw) {
              const resolved = path.resolve(gitDir, raw);
              common = realPathOf(resolved) ?? resolved;
            }
          } catch {
            if (path.basename(path.dirname(gitDir)) === 'worktrees') {
              const parent = path.dirname(path.dirname(gitDir));
              common = realPathOf(parent) ?? parent;
            }
          }
        }
      }
      if (!common) return null;
      const worktrees = path.join(common, 'worktrees');
      return { repoRoot: dir, worktreesDir: realPathOf(worktrees) ?? worktrees };
    } catch {
      /* no .git here; walk up */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** True when `dir` is covered by a user-named target (the worktree itself, an
 *  ancestor parent folder of it, or a target inside it — excluding the repo root). */
function isNamedWorktree(dir: string, named: string[], repoRoot: string): boolean {
  const realRepo = realPathOf(repoRoot) ?? path.resolve(repoRoot);
  const resolvedDir = path.resolve(dir);
  return named.some((target) => {
    const resolved = path.resolve(target);
    const realTarget = realPathOf(resolved) ?? resolved;
    if (realTarget === realRepo) return false;
    return (
      resolved === resolvedDir ||
      resolved.startsWith(`${resolvedDir}${path.sep}`) ||
      resolvedDir.startsWith(`${resolved}${path.sep}`)
    );
  });
}

/** True only when `dir` is a linked worktree of the same repository whose
 *  `<common git dir>/worktrees` is `worktreesDir` (gitdir is exactly one
 *  segment below `worktrees/`, so submodules at `worktrees/<wt>/modules/<sub>`
 *  are kept). */
function isSameRepoLinkedWorktree(dir: string, worktreesDir: string | null): boolean {
  if (!worktreesDir) return false;
  const gitDir = readGitDirFile(path.join(dir, '.git'));
  if (!gitDir) return false;
  const rel = path.relative(worktreesDir, gitDir);
  return (
    rel !== '' &&
    !rel.startsWith('..') &&
    !path.isAbsolute(rel) &&
    !rel.includes(path.sep) &&
    !rel.includes('/')
  );
}

/** Where a walk may lead. */
export interface WalkBounds {
  /** The folder every file taken must really be in, links resolved. The
   *  walked folder when absent. */
  within?: string;
  /** User-named paths (for keeping a named worktree or its parent folder). */
  named?: string[];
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
  const repo = projectRepoInfo(within);
  const allNamed = [...(automatic?.named ?? []), ...(bounds?.named ?? [])];
  if (!automatic && repo) {
    const realRepo = realPathOf(repo.repoRoot) ?? repo.repoRoot;
    if ((rootReal ?? root) !== realRepo) allNamed.push(root);
  }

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
      if (
        isDirectory &&
        repo &&
        isSameRepoLinkedWorktree(full, repo.worktreesDir) &&
        !isNamedWorktree(full, allNamed, repo.repoRoot)
      )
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
  const repo = projectRepoInfo(root);
  if (repo) {
    let named: string[] | undefined;
    let ancestor = path.resolve(root);
    for (const seg of parts.slice(0, -1)) {
      ancestor = path.join(ancestor, seg);
      if (isSameRepoLinkedWorktree(ancestor, repo.worktreesDir)) {
        named ??= namedTargets(root, 'shared');
        if (!isNamedWorktree(ancestor, named, repo.repoRoot)) return false;
      }
    }
  }
  const verdict = monomindIgnore().verdict(filePath);
  return verdict === 'included' || (verdict !== 'excluded' && !isIgnoredByGit(root, filePath));
}
