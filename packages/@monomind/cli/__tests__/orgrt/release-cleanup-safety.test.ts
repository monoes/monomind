// The origin-drift cleanup removes only clean worktrees really inside work/.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupReleaseWorktrees } from '../../src/orgrt/release-guard-cleanup.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const createdDirs: string[] = [];
afterEach(() => {
  while (createdDirs.length) rmSync(createdDirs.pop()!, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rel-clean-'));
  createdDirs.push(dir);
  return dir;
}

function makeRepo(): { repo: string; work: string } {
  const repo = temp();
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'initial');
  const work = join(repo, '.monomind/orgs/release/work');
  mkdirSync(work, { recursive: true });
  return { repo, work };
}

describe('release worktree cleanup', () => {
  it('does not follow a linked work directory', () => {
    const { repo, work } = makeRepo();
    const elsewhere = temp();
    const mine = join(elsewhere, 'mine');
    git(repo, 'worktree', 'add', '-q', mine, 'HEAD', '--detach');
    rmSync(work, { recursive: true });
    symlinkSync(elsewhere, work);

    const res = cleanupReleaseWorktrees(repo, 'release');

    expect(res.removed).toEqual([]);
    expect(existsSync(join(mine, 'a.txt'))).toBe(true);
  });

  it('keeps and lists a worktree with uncommitted work', () => {
    const { repo, work } = makeRepo();
    const wt = join(work, 'src');
    git(repo, 'worktree', 'add', '-q', wt, 'HEAD', '--detach');
    writeFileSync(join(wt, 'notes.md'), 'unfinished\n');

    const res = cleanupReleaseWorktrees(repo, 'release');

    expect(res.removed).toEqual([]);
    expect(res.remaining.map((r) => r.error)).toEqual(['dirty']);
    expect(existsSync(join(wt, 'notes.md'))).toBe(true);
  });

  it('removes nothing while a role may still work in it', () => {
    const { repo, work } = makeRepo();
    const wt = join(work, 'src');
    git(repo, 'worktree', 'add', '-q', wt, 'HEAD', '--detach');

    const res = cleanupReleaseWorktrees(repo, 'release', { stillRunning: true });

    expect(res.removed).toEqual([]);
    expect(res.remaining.map((r) => r.error)).toEqual(['role-still-running']);
    expect(existsSync(wt)).toBe(true);
  });

  it('saves detached commits before removing a clean worktree', () => {
    const { repo, work } = makeRepo();
    const wt = join(work, 'src');
    git(repo, 'worktree', 'add', '-q', wt, 'HEAD', '--detach');
    writeFileSync(join(wt, 'fix.txt'), 'fix\n');
    git(wt, 'add', 'fix.txt');
    git(wt, 'commit', '-q', '-m', 'fix');
    const sha = git(wt, 'rev-parse', 'HEAD');

    expect(cleanupReleaseWorktrees(repo, 'release').removed.length).toBe(1);
    expect(git(repo, 'for-each-ref', '--contains', sha, 'refs/monomind')).not.toBe('');
  });
});
