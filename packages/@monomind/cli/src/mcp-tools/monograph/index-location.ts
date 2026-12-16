/**
 * Where a project's monograph index is (#879).
 *
 * A linked git worktree usually has no index of its own; read tools then answer
 * from the main checkout's index and say so. Nothing here creates a database.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { monomindDir } from '../../utils/setup-dir.mjs';
import { readIndex as readInWorker } from './read-client.js';

export interface IndexLocation {
  dbPath: string;
  /** The checkout that owns the index. */
  root: string;
  /** The index belongs to the main checkout of the linked worktree asked about. */
  shared: boolean;
}

const MAX_LISTED_FILES = 5;

/** Databases found never built (no nodes, no build record): skipped when resolving. */
const _unbuilt = new Set<string>();

export const indexPathOf = (root: string): string => join(monomindDir(root), 'monograph.db');

export function _isValidDb(p: string): boolean {
  try {
    return statSync(p).size >= 100;
  } catch {
    return false;
  }
}

export function gitOutput(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      timeout: 10_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

interface GitRoots {
  toplevel: string;
  mainRoot: string | null;
}

/**
 * Roots found, by directory: a directory stays in the worktree it is in, and
 * every tool call looks them up several times (#880). Not finding any is not
 * remembered, as `git init` can change it.
 */
const _roots = new Map<string, GitRoots>();

/** The worktree containing `cwd`, and its main checkout when it is a linked one. */
function gitRoots(cwd: string): GitRoots | null {
  const known = _roots.get(cwd);
  if (known) return known;
  const roots = findGitRoots(cwd);
  if (roots) _roots.set(cwd, roots);
  return roots;
}

function findGitRoots(cwd: string): GitRoots | null {
  const out = gitOutput(cwd, [
    'rev-parse',
    '--show-toplevel',
    '--git-dir',
    '--git-common-dir',
  ])?.trim();
  if (!out) return null;
  const [toplevel, gitDir, commonDir] = out.split('\n');
  if (!toplevel || !gitDir || !commonDir) return null;
  const common = resolve(cwd, commonDir);
  // A bare repository or a submodule has no main checkout next to its git dir.
  const linked = resolve(cwd, gitDir) !== common && basename(common) === '.git';
  return { toplevel, mainRoot: linked ? dirname(common) : null };
}

/** The first usable index for `cwd`: its own, its worktree's, then the main checkout's. */
export function locateIndex(cwd: string): IndexLocation | null {
  const usable = (root: string, shared: boolean): IndexLocation | null => {
    const dbPath = indexPathOf(root);
    return _isValidDb(dbPath) && !_unbuilt.has(dbPath) ? { dbPath, root, shared } : null;
  };
  const direct = usable(cwd, false);
  if (direct) return direct;
  const roots = gitRoots(cwd);
  if (!roots) return null;
  return usable(roots.toplevel, false) ?? (roots.mainRoot ? usable(roots.mainRoot, true) : null);
}

/** The checkout whose files the index's paths describe: the caller's, even when the index is shared. */
export function sourceRootOf(cwd: string): string {
  const location = locateIndex(cwd);
  if (!location) return cwd;
  if (!location.shared) return location.root;
  return gitRoots(cwd)?.toplevel ?? cwd;
}

async function readIndex<T>(dbPath: string, read: (db: any) => T, fallback: T): Promise<T> {
  try {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const db = openDb(dbPath, { fileMustExist: true });
    try {
      return read(db);
    } finally {
      closeDb(db);
    }
  } catch {
    return fallback;
  }
}

/**
 * Databases found built, by the file found (inode and change time, as an inode
 * can be reused): a build never empties one in place. Saves every call opening
 * the index once more, which can wait on the lock of a build in progress (#880).
 */
const _built = new Map<string, string>();

/** False only when the database provably holds no build; unreadable ones are left to the tool. */
function isBuilt(dbPath: string): Promise<boolean> {
  let file: string | undefined;
  try {
    const { ino, ctimeMs } = statSync(dbPath);
    file = `${ino}:${ctimeMs}`;
  } catch {
    // missing: the read below says so
  }
  if (file !== undefined && _built.get(dbPath) === file) return Promise.resolve(true);
  return readIndex(
    dbPath,
    (db) => {
      const row = db
        .prepare(
          "SELECT EXISTS(SELECT 1 FROM nodes) OR EXISTS(SELECT 1 FROM index_meta WHERE key = 'indexed_at') AS built",
        )
        .get() as { built?: number } | undefined;
      if (row?.built === 1 && file !== undefined) _built.set(dbPath, file);
      return row?.built !== 0;
    },
    true,
  );
}

/** `locateIndex`, after passing over databases that were never built. */
export async function resolveIndex(cwd: string): Promise<IndexLocation | null> {
  for (const dbPath of _unbuilt) {
    if (existsSync(dbPath) && (await isBuilt(dbPath))) _unbuilt.delete(dbPath);
  }
  let location = locateIndex(cwd);
  while (location && !(await isBuilt(location.dbPath))) {
    _unbuilt.add(location.dbPath);
    location = locateIndex(cwd);
  }
  return location;
}

export function indexedRevision(dbPath: string): Promise<string | null> {
  return readIndex(
    dbPath,
    (db) => {
      const row = db
        .prepare(
          "SELECT value FROM index_meta WHERE key IN ('last_commit_hash','lastCommit') ORDER BY key = 'last_commit_hash' DESC LIMIT 1",
        )
        .get() as { value?: string } | undefined;
      const value = row?.value ?? '';
      return /^[0-9a-f]{7,40}$/i.test(value) ? value : null;
    },
    null,
  );
}

/** Files whose content in `cwd`'s worktree is not what the index was built from. */
async function differingFiles(cwd: string, dbPath: string): Promise<string[] | null> {
  const top = gitRoots(cwd)?.toplevel;
  if (!top) return null;
  try {
    // git diff and ls-files of the whole worktree: in the read worker (#880).
    return (await readInWorker('differingFiles', { dbPath, top })).value;
  } catch {
    return null;
  }
}

/** What a caller must know about an answer that came from another checkout's index. */
export async function sharedIndexNotice(cwd: string, location: IndexLocation): Promise<string> {
  const revision = await indexedRevision(location.dbPath);
  const files = await differingFiles(cwd, location.dbPath);
  let differs = 'The files that differ in this worktree could not be determined.';
  if (files?.length === 0) differs = 'No files differ in this worktree.';
  else if (files) {
    const more = files.length - MAX_LISTED_FILES;
    differs = `${files.length} file(s) differ in this worktree and are not reflected: ${files.slice(0, MAX_LISTED_FILES).join(', ')}${more > 0 ? ` (+${more} more)` : ''}.`;
  }
  return (
    `Note: this worktree has no built index of its own; answered from the shared index of the main checkout (${location.root}), ` +
    `built at ${revision ? revision.slice(0, 7) : 'an unrecorded revision'}. ${differs} Run monograph_build to index this worktree.`
  );
}
