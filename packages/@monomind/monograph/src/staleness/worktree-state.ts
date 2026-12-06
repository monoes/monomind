/**
 * What a graph was built from beyond its commit. A build records the content of
 * every path that differed from HEAD, so a later check can tell whether the
 * graph still describes the files: reverting, stashing or deleting an edit the
 * build read moves neither HEAD nor leaves the tree dirty, and an uncommitted
 * edit the build did read is not missing from the graph.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { readManifest } from '../pipeline/manifest.js';
import { DEFAULT_IGNORE, GENERATED_PATTERNS } from '../pipeline/scan-excludes.js';

/** `index_meta` key of the {@link BuildWorktree} of the last build. */
export const BUILD_WORKTREE_KEY = 'build_worktree';

/** A path's content: null when absent, an empty hash when it cannot be verified. */
export type ContentStamp = { hash: string; size: number; mtimeMs: number } | null;

export interface BuildWorktree {
  paths: Record<string, ContentStamp>;
  /** The report the build writes after reading the files, when inside the repository. */
  report?: string;
}

/** Larger files are compared by size and modification time only. */
const MAX_HASHED_BYTES = 16 * 1024 * 1024;
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
const UNVERIFIABLE: ContentStamp = { hash: '', size: -1, mtimeMs: 0 };
/** Ignored directories the graph still reads: its agents and skills, and opt-in tool assets. */
const READ_ANYWAY = new Set(['.claude', '.pi']);

/** Whether a change to this path could change the graph. */
function readByIndexer(path: string): boolean {
  const parts = path.split('/');
  // Empty for a directory, which git lists only for a nested repository.
  const name = parts.pop() as string;
  const ignored = (part: string) => DEFAULT_IGNORE.has(part) && !(name && READ_ANYWAY.has(part));
  return !parts.some(ignored) && !GENERATED_PATTERNS.some((pattern) => pattern.test(name));
}

function gitOptions(cwd: string) {
  return {
    cwd,
    encoding: 'utf8' as const,
    maxBuffer: MAX_GIT_OUTPUT,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, // #681: never take .git/index.lock
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'], // #371
  };
}

/** The two git calls behind {@link listDirtyPaths}, for a caller that runs them itself. */
export const DIRTY_PATH_ARGS = {
  prefix: ['rev-parse', '--show-prefix'],
  status: ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--', '.'],
} as const;

/** Output limit of those calls: a large worktree can list many paths. */
export const DIRTY_PATH_MAX_OUTPUT = MAX_GIT_OUTPUT;

/** The paths of `git status` output (see {@link DIRTY_PATH_ARGS}) the graph reads. */
export function dirtyPathsFrom(prefix: string, status: string): string[] {
  // Status paths are relative to the repository root, which may be above `root`.
  const strip = 3 + prefix.trim().length;
  // Porcelain v1 entries are `XY <path>`; ignored files are excluded by default.
  return status
    .split('\0')
    .filter((entry) => entry.length > 3)
    .map((entry) => entry.slice(strip))
    .filter(readByIndexer);
}

/**
 * The uncommitted paths under `root`, relative to it; null when git cannot say.
 * A failure must not read as "clean".
 */
export function listDirtyPaths(root: string): string[] | null {
  const git = (args: readonly string[]) => execFileSync('git', args, gitOptions(root));
  try {
    return dirtyPathsFrom(git(DIRTY_PATH_ARGS.prefix), git(DIRTY_PATH_ARGS.status));
  } catch {
    return null;
  }
}

function stampOf(file: string): ContentStamp {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() && !stat.isSymbolicLink()) return UNVERIFIABLE;
  const metadata = `${stat.size}:${stat.mtimeMs}`;
  let content: string | Buffer;
  try {
    if (stat.isSymbolicLink()) content = readlinkSync(file);
    else if (stat.size > MAX_HASHED_BYTES) content = metadata;
    else content = readFileSync(file);
  } catch {
    content = metadata; // unreadable: unchanged for as long as its metadata is
  }
  const hash = createHash('sha1').update(content).digest('hex');
  return { hash, size: stat.size, mtimeMs: stat.mtimeMs };
}

/** Whether the file still holds what was recorded; its content is read only if it may differ. */
function sameContent(file: string, recorded: ContentStamp): boolean {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch {
    return recorded === null;
  }
  if (!recorded?.hash || recorded.size !== stat.size) return false;
  return recorded.mtimeMs === stat.mtimeMs || stampOf(file)?.hash === recorded.hash;
}

/** The uncommitted content under `root` right now; null when git cannot say. */
export function captureBuildWorktree(root: string, report?: string): BuildWorktree | null {
  const dirty = listDirtyPaths(root);
  if (!dirty) return null;
  const paths = dirty
    .filter((path) => path !== report)
    .map((path) => [path, stampOf(join(root, path))] as const);
  return { paths: Object.fromEntries(paths), report };
}

/** The record of a build: what changed while it ran matches neither end of it. */
export function settleBuildWorktree(before: BuildWorktree, after: BuildWorktree): BuildWorktree {
  const names = new Set([...Object.keys(before.paths), ...Object.keys(after.paths)]);
  const paths = [...names].map((path) => {
    const [a, b] = [before, after].map((side) =>
      Object.hasOwn(side.paths, path) ? side.paths[path] : undefined,
    );
    const held = a !== undefined && b !== undefined && a?.hash === b?.hash;
    return [path, held ? (a as ContentStamp) : UNVERIFIABLE] as const;
  });
  return { paths: Object.fromEntries(paths), report: before.report };
}

/** The stored record; null for an index built without one. */
export function parseBuildWorktree(raw: string | undefined): BuildWorktree | null {
  try {
    const value = JSON.parse(raw ?? '') as BuildWorktree;
    return value && typeof value.paths === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * The paths under `root` whose content is not what the graph was built from,
 * given those uncommitted now. Without a record, every uncommitted path.
 */
export function unreflectedPaths(
  root: string,
  built: BuildWorktree | null,
  dirty: string[],
): string[] {
  if (!built) return dirty;
  const added = dirty.filter((p) => p !== built.report && !Object.hasOwn(built.paths, p));
  const changed = Object.entries(built.paths)
    .filter(([path, stamp]) => !sameContent(join(root, path), stamp))
    .map(([path]) => path);
  return [...added, ...changed].sort();
}

function readMetaValue(db: Database.Database, key: string): string | undefined {
  try {
    const row = db.prepare('SELECT value FROM index_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  } catch {
    return undefined;
  }
}

/**
 * The files under `root` (the indexed directory, or the same one of another
 * worktree) whose content is not what the graph was built from, commits since
 * included; null when git cannot say.
 */
export function filesDifferingFromBuild(db: Database.Database, root: string): Set<string> | null {
  const commit = readMetaValue(db, 'last_commit_hash');
  if (!commit || !/^[0-9a-f]{7,40}$/i.test(commit)) return null;
  let listed: string;
  try {
    const git = (args: string[]) => execFileSync('git', args, gitOptions(root));
    listed =
      git(['diff', '--name-only', '--no-renames', '--relative', '-z', commit, '--']) +
      git(['ls-files', '--others', '--exclude-standard', '-z']);
  } catch {
    return null;
  }
  const files = new Set(listed.split('\0').filter((path) => path && readByIndexer(path)));
  // What the build read uncommitted is compared with that, not with the commit.
  const built = parseBuildWorktree(readMetaValue(db, BUILD_WORKTREE_KEY));
  for (const [path, stamp] of Object.entries(built?.paths ?? {})) {
    if (sameContent(join(root, path), stamp)) files.delete(path);
    else files.add(path);
  }
  return files;
}

/** Whether a file of the graph, read from `root`, is no longer the one indexed. */
export function changedSinceBuild(db: Database.Database, root: string): (path: string) => boolean {
  const files = filesDifferingFromBuild(db, root);
  if (files) return (path) => files.has(path);
  // Without git, anything modified since the build started.
  const finished = Date.parse(readMetaValue(db, 'indexed_at') ?? '');
  const started = finished - (readManifest(db)?.durationMs ?? 0);
  return (path) => {
    try {
      return statSync(join(root, path)).mtimeMs > started;
    } catch {
      return !Number.isNaN(started);
    }
  };
}
