/**
 * What a graph was built from beyond its commit. A build records the content of
 * every path that differed from HEAD, so a later check can tell whether the
 * graph still describes the files: reverting, stashing or deleting an edit the
 * build read moves neither HEAD nor leaves the tree dirty, and an uncommitted
 * edit the build did read is not missing from the graph.
 */
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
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

/**
 * The uncommitted paths under `root`, relative to it; null when git cannot say.
 * A failure must not read as "clean".
 */
export function listDirtyPaths(root: string): string[] | null {
  const options = {
    cwd: root,
    encoding: 'utf8' as const,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, // #681: never take .git/index.lock
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'], // #371
  };
  try {
    // Status paths are relative to the repository root, which may be above `root`.
    const prefix = execSync('git rev-parse --show-prefix', options).trim();
    const out = execSync(
      'git status --porcelain -z --no-renames --untracked-files=all -- .',
      options,
    );
    // Porcelain v1 entries are `XY <path>`; ignored files are excluded by default.
    return out
      .split('\0')
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3 + prefix.length))
      .filter(readByIndexer);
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
  try {
    let content: string | Buffer;
    if (stat.isSymbolicLink()) content = readlinkSync(file);
    else if (!stat.isFile()) return UNVERIFIABLE;
    else if (stat.size > MAX_HASHED_BYTES) content = `${stat.size}:${stat.mtimeMs}`;
    else content = readFileSync(file);
    const hash = createHash('sha1').update(content).digest('hex');
    return { hash, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return UNVERIFIABLE;
  }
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
