// Only a role tree is ever inspected or removed, and never one of a live run.
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupOrgDirPreservingWorktrees } from '../../src/orgrt/org-dir-delete.js';
import { releaseRunClaim } from '../../src/orgrt/worktree-accept.js';
import {
  allocateRoleWorktree,
  preserveAndRemoveWorktree,
} from '../../src/orgrt/worktree-preserve.js';
import { sweepKeptWorktreesAtStart } from '../../src/orgrt/worktree-sweep.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const createdDirs: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];
afterEach(() => {
  while (children.length) children.pop()!.kill('SIGKILL');
  while (createdDirs.length) rmSync(createdDirs.pop()!, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wt-accept-'));
  createdDirs.push(dir);
  return dir;
}

function makeRepo(): { repo: string; orgDir: string } {
  const repo = temp();
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'initial');
  const orgDir = join(repo, '.monomind/orgs/demo');
  mkdirSync(orgDir, { recursive: true });
  return { repo, orgDir };
}

function addTree(repo: string, wt: string): string {
  git(repo, 'worktree', 'add', '-q', wt, 'HEAD', '--detach');
  return wt;
}

const sweep = (repo: string) => sweepKeptWorktreesAtStart({ repoRoot: repo, orgName: 'demo' });
const run = (repo: string, wtPath: string) =>
  preserveAndRemoveWorktree({ repoRoot: repo, orgName: 'demo', runId: 'r1', roleId: 'dev', wtPath });
const untouched = (res: ReturnType<typeof sweep>) => {
  expect(res.reclaimed).toEqual([]);
  expect(res.remaining).toEqual([]);
};

describe('what counts as a role tree', () => {
  it('does not follow a linked worktree-* entry to the operator’s own worktree', () => {
    const { repo, orgDir } = makeRepo();
    const mine = addTree(repo, join(temp(), 'mine'));
    symlinkSync(mine, join(orgDir, 'worktree-zz'));

    untouched(sweep(repo));
    expect(run(repo, join(orgDir, 'worktree-zz')).action).toBe('kept');
    expect(existsSync(join(mine, 'a.txt'))).toBe(true);
  });

  it('leaves trees with other names, or deeper than a direct child, alone', () => {
    const { repo, orgDir } = makeRepo();
    const other = addTree(repo, join(orgDir, 'review'));
    const deep = addTree(repo, join(orgDir, 'work/worktree-x'));

    untouched(sweep(repo));
    expect(run(repo, other).action).toBe('kept');
    expect(run(repo, deep).action).toBe('kept');
    expect(existsSync(other)).toBe(true);
    expect(existsSync(deep)).toBe(true);
  });

  it('leaves everything alone when the org directory is a link', () => {
    const { repo, orgDir } = makeRepo();
    const elsewhere = temp();
    const wt = addTree(repo, join(elsewhere, 'worktree-dev'));
    rmSync(orgDir, { recursive: true });
    symlinkSync(elsewhere, orgDir);

    untouched(sweep(repo));
    expect(existsSync(wt)).toBe(true);
  });

  it('does not add a worktree through a dangling link at the preferred path', () => {
    const { repo, orgDir } = makeRepo();
    const target = join(temp(), 'planted');
    symlinkSync(target, join(orgDir, 'worktree-dev'));

    const { path } = allocateRoleWorktree({
      repoRoot: repo,
      orgName: 'demo',
      runId: 'r2',
      roleId: 'dev',
      baseName: 'worktree-dev',
    });

    expect(path).not.toBe(join(orgDir, 'worktree-dev'));
    expect(existsSync(target)).toBe(false);
    expect(lstatSync(join(orgDir, 'worktree-dev')).isSymbolicLink()).toBe(true);
  });
});

describe('a tree of a live run', () => {
  const allocate = (repo: string, runId: string) =>
    allocateRoleWorktree({
      repoRoot: repo,
      orgName: 'demo',
      runId,
      roleId: 'dev',
      baseName: 'worktree-dev',
    }).path;

  it('is not swept, deleted or replaced while its run holds it', () => {
    const { repo, orgDir } = makeRepo();
    const wt = allocate(repo, 'r1');

    untouched(sweep(repo));
    expect(allocate(repo, 'r2')).not.toBe(wt);
    cleanupOrgDirPreservingWorktrees(repo, 'demo', orgDir);
    expect(existsSync(wt)).toBe(true);

    releaseRunClaim(repo, 'demo', 'r1');
    releaseRunClaim(repo, 'demo', 'r2');
    expect(sweep(repo).reclaimed.map((r) => r.path)).toContain(wt);
  });

  it('is free for other processes once its run released it', () => {
    const { repo } = makeRepo();
    const wt = allocate(repo, 'r1');
    const marker = join(repo, '.git/worktrees/worktree-dev/monomind-owner.json');
    // Another process sees this one's pid, alive, in the marker.
    const elsewhere = () => {
      const owner = JSON.parse(readFileSync(marker, 'utf8'));
      const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
      children.push(other);
      writeFileSync(marker, JSON.stringify({ ...owner, pid: other.pid, pidStart: undefined }));
    };
    releaseRunClaim(repo, 'demo', 'r1');
    elsewhere();

    expect(sweep(repo).reclaimed.map((r) => r.path)).toContain(wt);
  });

  it('is not swept while another process owns it', () => {
    const { repo } = makeRepo();
    const wt = allocate(repo, 'r1');
    releaseRunClaim(repo, 'demo', 'r1');
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    children.push(other);
    const marker = join(repo, '.git/worktrees/worktree-dev/monomind-owner.json');
    writeFileSync(marker, JSON.stringify({ org: 'demo', run: 'r1', pid: other.pid }));

    untouched(sweep(repo));
    expect(existsSync(wt)).toBe(true);
  });

  it('is not swept when runtime.json names another live process and the tree has no owner', () => {
    const { repo, orgDir } = makeRepo();
    const wt = addTree(repo, join(orgDir, 'worktree-dev'));
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    children.push(other);
    writeFileSync(
      join(orgDir, 'runtime.json'),
      JSON.stringify({ status: 'running', run: 'r1', pid: other.pid }),
    );

    untouched(sweep(repo));
    expect(existsSync(wt)).toBe(true);
  });
});
