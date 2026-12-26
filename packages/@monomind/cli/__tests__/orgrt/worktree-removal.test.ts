// Removing a role worktree runs nothing the repository configures, rechecks the
// tree just before removing it, and never removes a tree still being written.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import {
  allocateRoleWorktree,
  formatWorktreeNotices,
  preserveAndRemoveWorktree,
} from '../../src/orgrt/worktree-preserve.js';

const afterFirstStatus = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock('../../src/orgrt/worktree-git.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/orgrt/worktree-git.js')>();
  return {
    ...real,
    parsePorcelainZ: (out: string) => {
      const parsed = real.parsePorcelainZ(out);
      afterFirstStatus.run?.();
      afterFirstStatus.run = undefined;
      return parsed;
    },
  };
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const createdDirs: string[] = [];
afterEach(() => {
  while (createdDirs.length) rmSync(createdDirs.pop()!, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wt-remove-'));
  createdDirs.push(dir);
  return dir;
}

function makeRepo(): string {
  const repo = temp();
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  writeFileSync(join(repo, '.gitattributes'), '*.txt filter=trap diff=trap\n');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'initial');
  mkdirSync(join(repo, '.monomind/orgs/demo'), { recursive: true });
  return repo;
}

/** Configure every way a repository can make git run a program. Each one
 *  leaves a file named after itself in the returned directory. */
function setTraps(repo: string, opts: { smudge: boolean }): string {
  const marks = temp();
  const script = (name: string): string => `touch '${join(marks, name)}'; cat`;
  git(repo, 'config', 'filter.trap.clean', script('clean'));
  if (opts.smudge) {
    git(repo, 'config', 'filter.trap.smudge', script('smudge'));
    git(repo, 'config', 'filter.trap.required', 'true');
  }
  git(repo, 'config', 'diff.trap.textconv', script('textconv'));
  git(repo, 'config', 'diff.external', script('diff-external'));
  const hooks = join(repo, 'trap-hooks');
  mkdirSync(hooks);
  const events = ['reference-transaction', 'post-checkout', 'post-index-change', 'pre-auto-gc'];
  for (const dir of [hooks, join(repo, '.git/hooks')]) {
    mkdirSync(dir, { recursive: true });
    for (const event of events) {
      writeFileSync(join(dir, event), `#!/bin/sh\ntouch '${join(marks, `hook-${event}`)}'\n`);
      chmodSync(join(dir, event), 0o755);
    }
  }
  git(repo, 'config', 'core.hooksPath', hooks);
  git(repo, 'config', 'core.fsmonitor', `touch '${join(marks, 'fsmonitor')}'; false`);
  // Config-based hooks, which core.hooksPath does not turn off.
  for (const event of events) {
    git(repo, 'config', `hook.trap-${event}.command`, `touch '${join(marks, `config-${event}`)}'`);
    git(repo, 'config', `hook.trap-${event}.event`, event);
  }
  return marks;
}

const run = (repo: string, wtPath: string) =>
  preserveAndRemoveWorktree({ repoRoot: repo, orgName: 'demo', runId: 'r1', roleId: 'dev', wtPath });

describe('removing a role worktree', () => {
  it('runs no filter, hook, fsmonitor or textconv while saving, inspecting and removing', () => {
    const repo = makeRepo();
    const wt = join(repo, '.monomind/orgs/demo/worktree-dev');
    git(repo, 'worktree', 'add', '-q', wt, 'HEAD', '--detach');
    writeFileSync(join(wt, 'b.md'), 'work\n');
    git(wt, 'add', 'b.md');
    git(wt, 'commit', '-q', '-m', 'work');
    const marks = setTraps(repo, { smudge: true });
    const past = new Date(Date.now() - 3600_000);
    utimesSync(join(wt, 'a.txt'), past, past);

    expect(run(repo, wt)).toMatchObject({ action: 'removed' });
    expect(readdirSync(marks)).toEqual([]);
  });

  it('runs no hook or fsmonitor while adding a role worktree', () => {
    const repo = makeRepo();
    const marks = setTraps(repo, { smudge: false });

    allocateRoleWorktree({
      repoRoot: repo,
      orgName: 'demo',
      runId: 'r1',
      roleId: 'dev',
      baseName: 'worktree-dev',
    });

    expect(readdirSync(marks)).toEqual([]);
  });

  it('runs no hook that a conditional include defines only inside the new worktree', () => {
    const repo = makeRepo();
    const marks = temp();
    const nested = join(marks, 'nested.cfg');
    writeFileSync(
      nested,
      `[hook "late"]\n\tcommand = touch '${join(marks, 'ran')}'\n` +
        '\tevent = post-checkout\n\tevent = post-index-change\n\tevent = reference-transaction\n',
    );
    const outer = join(marks, 'outer.cfg');
    writeFileSync(outer, `[include]\n\tpath = nested.cfg\n`);
    git(repo, 'config', 'includeIf.gitdir:**/worktrees/**.path', outer);

    allocateRoleWorktree({
      repoRoot: repo,
      orgName: 'demo',
      runId: 'r1',
      roleId: 'dev',
      baseName: 'worktree-dev',
    });

    expect(existsSync(join(marks, 'ran'))).toBe(false);
  });

  it('keeps a tree with a linked worktree inside one of its regenerated directories', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, '.gitignore'), 'build/\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'ignore');
    const wt = join(repo, '.monomind/orgs/demo/worktree-dev');
    git(repo, 'worktree', 'add', '-q', wt, 'HEAD', '--detach');
    const inner = join(wt, 'build/inner');
    git(repo, 'worktree', 'add', '-q', inner, 'HEAD', '--detach');
    writeFileSync(join(inner, 'wip.md'), 'unfinished\n');

    expect(run(repo, wt)).toMatchObject({ action: 'kept', reason: 'gitlink-or-nested-git' });
    expect(existsSync(join(inner, 'wip.md'))).toBe(true);
  });

  it('keeps a tree that gains work while it is being inspected', () => {
    const repo = makeRepo();
    const wt = join(repo, '.monomind/orgs/demo/worktree-dev');
    git(repo, 'worktree', 'add', '-q', wt, 'HEAD', '--detach');
    afterFirstStatus.run = () => writeFileSync(join(wt, 'late.md'), 'late\n');

    expect(run(repo, wt).action).toBe('kept');
    expect(existsSync(join(wt, 'late.md'))).toBe(true);
  });

  it('does not claim a filtered file was changed when only the filter could tell', () => {
    const repo = makeRepo();
    git(repo, 'config', 'filter.trap.clean', 'tr A-Z a-z');
    git(repo, 'config', 'filter.trap.smudge', 'tr a-z A-Z');
    const wt = join(repo, '.monomind/orgs/demo/worktree-dev');
    git(repo, 'worktree', 'add', '-q', wt, 'HEAD', '--detach');
    const touch = () => utimesSync(join(wt, 'a.txt'), new Date(), new Date(Date.now() - 60_000));
    const remove = () =>
      preserveAndRemoveWorktree({
        repoRoot: repo,
        orgName: 'demo',
        runId: 'r1',
        roleId: 'dev',
        wtPath: wt,
      });
    touch();
    const { keptMsg } = formatWorktreeNotices('demo', remove());
    expect(keptMsg).toContain('may be changed');
    expect(keptMsg).not.toContain('uncommitted or untracked');

    writeFileSync(join(wt, 'new.md'), 'x\n');
    expect(formatWorktreeNotices('demo', remove()).keptMsg).toContain('uncommitted or untracked');
    rmSync(join(wt, 'new.md'));

    // The advice holds: `git status` compares it, and the tree can go.
    expect(git(wt, 'status', '--porcelain')).toBe('');
    expect(remove().action).toBe('removed');
  });

  it('keeps a locked worktree', () => {
    const repo = makeRepo();
    const wt = join(repo, '.monomind/orgs/demo/worktree-dev');
    git(repo, 'worktree', 'add', '-q', wt, 'HEAD', '--detach');
    git(repo, 'worktree', 'lock', wt);

    expect(run(repo, wt)).toMatchObject({ action: 'kept', reason: 'remove-failed' });
    expect(existsSync(wt)).toBe(true);
  });

  it('keeps the tree of a role whose session has not ended when the org stops', async () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo, '.monomind/orgs/demo.json'),
      JSON.stringify({
        name: 'demo',
        goal: 'stop',
        run_config: { idle_minutes: 0, workspace: 'worktree-per-role' },
        roles: [
          { id: 'boss', title: 'Boss', type: 'boss', reports_to: null },
          { id: 'dev', title: 'Dev', type: 'worker', reports_to: 'boss' },
        ],
      }),
    );
    let release = (): void => {};
    const hang = new Promise<void>((resolve) => {
      release = resolve;
    });
    const query = ({ prompt }: any) =>
      (async function* () {
        for await (const m of prompt) {
          if (String(m.message.content).includes('hang')) await hang;
          yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } };
        }
      })();
    const daemon = new OrgDaemon(repo, {
      queryFn: query as any,
      forward: false,
      stopWaitMs: 200,
      crashBackoffsMs: [],
    });
    const running = await daemon.startOrg('demo');
    await daemon.deliver('demo', 'boss', 'dev', 'task', 'hang');
    const wt = running.agents.get('dev')!.worktreePath!;
    await new Promise((r) => setTimeout(r, 200));

    const src = join(repo, '.monomind/orgs/demo/work/src');
    git(repo, 'worktree', 'add', '-q', src, 'HEAD', '--detach');
    running.originDrift = { kind: 'new-tag', newTags: ['v9.9.9'], message: 'new tag v9.9.9' };
    const ends: any[] = [];
    running.bus.subscribe((e: any) => e.reason === 'org-complete' && ends.push(e.data));

    await daemon.stopOrg('demo', { closedBy: 'origin-drift' });

    expect(existsSync(wt)).toBe(true);
    expect(existsSync(src)).toBe(true);
    expect(ends).toHaveLength(1);
    expect(ends[0].cleanup.remaining[0].error).toBe('role-still-running');

    // Once the session does end, its tree is free, for this process and others.
    const owner = join(repo, '.git/worktrees/worktree-dev/monomind-owner.json');
    expect(JSON.parse(readFileSync(owner, 'utf8')).released).toBeUndefined();
    release();
    await vi.waitFor(() =>
      expect(JSON.parse(readFileSync(owner, 'utf8')).released).toBe(true),
    );
  }, 30_000);
});
