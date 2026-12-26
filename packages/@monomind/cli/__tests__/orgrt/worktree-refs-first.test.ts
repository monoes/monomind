// Commits are anchored before any reason to keep a tree is decided, large
// trees are still inspected, and a notice never invites losing work.
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatWorktreeNotices,
  preserveAndRemoveWorktree,
} from '../../src/orgrt/worktree-preserve.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();
}

const createdDirs: string[] = [];
afterEach(() => {
  while (createdDirs.length) rmSync(createdDirs.pop()!, { recursive: true, force: true });
});

function makeRepo(...init: string[]): string {
  const repo = mkdtempSync(join(tmpdir(), 'wt-refs-'));
  createdDirs.push(repo);
  git(repo, 'init', '-q', ...init);
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-q', '-m', 'initial');
  mkdirSync(join(repo, '.monomind/orgs/demo'), { recursive: true });
  return repo;
}

function addTree(repo: string, name = 'worktree-dev'): string {
  const wt = join(repo, '.monomind/orgs/demo', name);
  git(repo, 'worktree', 'add', '-q', wt, 'HEAD', '--detach');
  return wt;
}

function commit(wt: string, file: string): string {
  writeFileSync(join(wt, file), `${file}\n`);
  git(wt, 'add', file);
  git(wt, 'commit', '-q', '-m', file);
  return git(wt, 'rev-parse', 'HEAD');
}

const run = (repo: string, wtPath: string) =>
  preserveAndRemoveWorktree({ repoRoot: repo, orgName: 'demo', runId: 'r1', roleId: 'dev', wtPath });

const isSaved = (repo: string, sha: string): boolean =>
  git(repo, 'for-each-ref', '--contains', sha, 'refs/monomind') !== '';

const notice = (repo: string, wt: string): string =>
  formatWorktreeNotices('demo', run(repo, wt)).keptMsg ?? '';

describe('refs are saved first', () => {
  it('saves commits of a tree kept for a gitlink and does not suggest --force', () => {
    const sub = makeRepo();
    const repo = makeRepo();
    const subSha = git(sub, 'rev-parse', 'HEAD');
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${subSha},vendor`);
    git(repo, 'commit', '-q', '-m', 'submodule');
    const wt = addTree(repo);
    const sha = commit(wt, 'work.txt');

    const msg = notice(repo, wt);

    expect(isSaved(repo, sha)).toBe(true);
    expect(msg).not.toContain('--force');
    expect(msg).toMatch(/would be lost/);
  });

  it('saves commits when the tree cannot be inspected', () => {
    const repo = makeRepo();
    const wt = addTree(repo);
    const sha = commit(wt, 'work.txt');
    writeFileSync(join(repo, '.git/worktrees/worktree-dev/index'), 'not an index');

    const res = run(repo, wt);

    expect(res.action).toBe('kept');
    expect(isSaved(repo, sha)).toBe(true);
  });

  it('saves commits of a tree whose .git pointer is gone', () => {
    const repo = makeRepo();
    const wt = addTree(repo);
    const sha = commit(wt, 'work.txt');
    rmSync(join(wt, '.git'));

    expect(run(repo, wt).action).toBe('kept');
    expect(isSaved(repo, sha)).toBe(true);
  });

  it('saves a commit held only by a per-worktree ref', () => {
    const repo = makeRepo();
    const wt = addTree(repo);
    const sha = git(wt, 'commit-tree', '-m', 'aside', git(wt, 'rev-parse', 'HEAD^{tree}'));
    git(wt, 'update-ref', 'refs/worktree/aside', sha);

    run(repo, wt);

    expect(isSaved(repo, sha)).toBe(true);
  });

  it('saves a detached commit of a reftable repository', () => {
    const repo = makeRepo('--ref-format=reftable');
    const wt = addTree(repo);
    const sha = commit(wt, 'work.txt');
    git(wt, 'checkout', '-q', '--detach', git(repo, 'rev-parse', 'HEAD'));

    run(repo, wt);

    expect(isSaved(repo, sha)).toBe(true);
  });

  it('keeps a tree whose reflog is not a regular file, even on a branch', () => {
    const repo = makeRepo();
    const wt = addTree(repo);
    git(wt, 'checkout', '-q', '-b', 'topic');
    const log = join(repo, '.git/worktrees/worktree-dev/logs/HEAD');
    renameSync(log, `${log}.real`);
    symlinkSync(`${log}.real`, log);

    expect(run(repo, wt).action).toBe('kept');
  });

  it('says what a forced removal would discard when everything committed has a ref', () => {
    const repo = makeRepo();
    const wt = addTree(repo);
    commit(wt, 'work.txt');
    writeFileSync(join(wt, 'wip.txt'), 'wip\n');

    const msg = notice(repo, wt);

    expect(msg).toContain('git worktree remove --force');
    expect(msg).toMatch(/discards the uncommitted and untracked changes/);
  });

  it('does not suggest --force when the ref could not be written', () => {
    const repo = makeRepo();
    git(repo, 'update-ref', 'refs/monomind', 'HEAD');
    const wt = addTree(repo);
    commit(wt, 'work.txt');

    const res = run(repo, wt);

    expect(res.action).toBe('kept');
    expect(res.reason).toBe('ref-write-failed');
    expect(formatWorktreeNotices('demo', res).keptMsg).not.toContain('--force');
  });
});

describe('large trees', () => {
  it('reclaims a tree whose git output exceeds 1 MiB', () => {
    const repo = makeRepo();
    const dir = join(repo, 'd'.repeat(200));
    mkdirSync(dir);
    for (let i = 0; i < 4000; i++) writeFileSync(join(dir, `${'f'.repeat(200)}${i}`), '');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'many long paths');
    const wt = addTree(repo);

    expect(run(repo, wt)).toMatchObject({ action: 'removed' });
  }, 120_000);

  it('does not count or enter regenerated directories when looking for a nested .git', () => {
    const repo = makeRepo();
    const wt = addTree(repo);
    for (let p = 0; p < 51; p++) {
      const pkg = join(wt, 'node_modules', `p${p}`);
      mkdirSync(pkg, { recursive: true });
      for (let i = 0; i < 1000; i++) writeFileSync(join(pkg, `f${i}`), '');
    }

    expect(run(repo, wt)).toMatchObject({ action: 'removed' });
  }, 120_000);
});
