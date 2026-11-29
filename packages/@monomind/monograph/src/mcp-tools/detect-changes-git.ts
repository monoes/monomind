/**
 * The git side of change detection: merge-base against the working tree plus
 * untracked files. Paths are relative to `repoPath`, like the index's.
 */

import { spawnSync } from 'node:child_process';

const MAX_STDOUT = 16 * 1_048_576;

export interface LineRange {
  start: number;
  end: number;
}

export interface FileHunks {
  /** Removed lines, numbered as at the merge-base. */
  removed: LineRange[];
  /** Added lines, numbered as in the working tree. */
  added: LineRange[];
}

function git(repoPath: string, args: string[]): string {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: repoPath,
    encoding: 'utf-8',
    maxBuffer: MAX_STDOUT,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `git ${args[0]} exited ${result.status}`);
  }
  return result.stdout ?? '';
}

const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--relative'];

const nulList = (out: string): string[] => out.split('\0').filter(Boolean);

export function findMergeBase(repoPath: string, base: string): string {
  try {
    return git(repoPath, ['merge-base', base, 'HEAD']).trim();
  } catch (err) {
    const detail = err instanceof Error && err.message ? ` (${err.message.split('\n')[0]})` : '';
    throw new Error(`git found no merge-base of ${base} and HEAD${detail}`);
  }
}

/** Tracked files that differ from `rev` (committed, staged or unstaged), and untracked ones. */
export function listChanges(
  repoPath: string,
  rev: string,
): { tracked: string[]; untracked: string[] } {
  const ownFile = (path: string) => !path.startsWith('.monomind/');
  return {
    tracked: nulList(git(repoPath, [...DIFF, '--name-only', '-z', rev, '--'])).filter(ownFile),
    untracked: nulList(git(repoPath, ['ls-files', '--others', '--exclude-standard', '-z'])).filter(
      ownFile,
    ),
  };
}

export function fileHunks(repoPath: string, rev: string, path: string): FileHunks {
  const patch = git(repoPath, [...DIFF, '--unified=0', rev, '--', `:(literal)${path}`]);
  const hunks: FileHunks = { removed: [], added: [] };
  const range = (start: string, count = '1'): LineRange | null =>
    Number(count) === 0 ? null : { start: Number(start), end: Number(start) + Number(count) - 1 };
  for (const m of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const removed = range(m[1], m[2]);
    const added = range(m[3], m[4]);
    if (removed) hunks.removed.push(removed);
    if (added) hunks.added.push(added);
  }
  return hunks;
}

/** The file as it was at `rev`, or null when it did not exist there. */
export function fileAt(repoPath: string, rev: string, path: string): string | null {
  try {
    return git(repoPath, ['show', `${rev}:./${path}`]);
  } catch {
    return null;
  }
}
