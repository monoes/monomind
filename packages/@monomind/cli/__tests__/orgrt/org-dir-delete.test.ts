// Deleting an org directory never follows a link and never leaves it.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupOrgDirPreservingWorktrees } from '../../src/orgrt/org-dir-delete.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const createdDirs: string[] = [];
afterEach(() => {
  while (createdDirs.length) rmSync(createdDirs.pop()!, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function makeRepo(): { repo: string; orgDir: string } {
  const repo = temp('org-del-');
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  writeFileSync(join(repo, 'README.md'), 'initial\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-q', '-m', 'initial');
  const orgDir = join(repo, '.monomind/orgs/demo');
  mkdirSync(orgDir, { recursive: true });
  return { repo, orgDir };
}

function dirtyTree(repo: string, path: string): void {
  git(repo, 'worktree', 'add', '-q', path, 'HEAD', '--detach');
  writeFileSync(join(path, 'wip.txt'), 'work\n');
}

const isLink = (p: string) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

describe('deleting an org directory', () => {
  it('unlinks a link to an ancestor of a kept tree instead of entering it', () => {
    const { repo, orgDir } = makeRepo();
    dirtyTree(repo, join(orgDir, 'worktree-a'));
    writeFileSync(join(repo, 'precious.txt'), 'user data\n');
    symlinkSync(repo, join(orgDir, 'link'));

    const res = cleanupOrgDirPreservingWorktrees(repo, 'demo', orgDir);

    expect(res.kept.map((k) => k.path)).toEqual([join(orgDir, 'worktree-a')]);
    expect(existsSync(join(repo, 'precious.txt'))).toBe(true);
    expect(existsSync(join(repo, 'README.md'))).toBe(true);
    expect(existsSync(join(repo, '.git/HEAD'))).toBe(true);
    expect(existsSync(join(orgDir, 'worktree-a/wip.txt'))).toBe(true);
    expect(isLink(join(orgDir, 'link'))).toBe(false);
  });

  it('refuses an org directory that is itself a link', () => {
    const { repo, orgDir } = makeRepo();
    const elsewhere = temp('org-del-out-');
    writeFileSync(join(elsewhere, 'precious.txt'), 'user data\n');
    rmSync(orgDir, { recursive: true });
    symlinkSync(elsewhere, orgDir);

    const res = cleanupOrgDirPreservingWorktrees(repo, 'demo', orgDir);

    expect(res.refused.map((r) => r.path)).toEqual([orgDir]);
    expect(existsSync(join(elsewhere, 'precious.txt'))).toBe(true);
  });

  it('refuses a directory that is not orgs/<org>', () => {
    const { repo } = makeRepo();
    writeFileSync(join(repo, 'precious.txt'), 'user data\n');

    const res = cleanupOrgDirPreservingWorktrees(repo, 'demo', repo);

    expect(res.refused.length).toBe(1);
    expect(existsSync(join(repo, 'precious.txt'))).toBe(true);
  });

  it('removes links without their targets when nothing is kept', () => {
    const { repo, orgDir } = makeRepo();
    const elsewhere = temp('org-del-out-');
    writeFileSync(join(elsewhere, 'precious.txt'), 'user data\n');
    mkdirSync(join(orgDir, 'run-1/deep'), { recursive: true });
    symlinkSync(elsewhere, join(orgDir, 'run-1/deep/out'));
    symlinkSync(join(elsewhere, 'precious.txt'), join(orgDir, 'file-link'));

    const res = cleanupOrgDirPreservingWorktrees(repo, 'demo', orgDir);

    expect(res.refused).toEqual([]);
    expect(existsSync(orgDir)).toBe(false);
    expect(existsSync(join(elsewhere, 'precious.txt'))).toBe(true);
  });

  it('keeps a direct child that holds a linked worktree or a tree git no longer lists', () => {
    const { repo, orgDir } = makeRepo();
    dirtyTree(repo, join(orgDir, 'worktree-a'));
    dirtyTree(repo, join(orgDir, 'work/deep/src'));
    mkdirSync(join(orgDir, 'worktree-unlisted'));
    writeFileSync(join(orgDir, 'worktree-unlisted/wip.txt'), 'work\n');
    mkdirSync(join(orgDir, 'run-1'));
    writeFileSync(join(orgDir, 'run-1/bus.jsonl'), '{}\n');

    cleanupOrgDirPreservingWorktrees(repo, 'demo', orgDir);

    expect(existsSync(join(orgDir, 'work/deep/src/wip.txt'))).toBe(true);
    expect(existsSync(join(orgDir, 'worktree-unlisted/wip.txt'))).toBe(true);
    expect(existsSync(join(orgDir, 'run-1'))).toBe(false);
  });
});
