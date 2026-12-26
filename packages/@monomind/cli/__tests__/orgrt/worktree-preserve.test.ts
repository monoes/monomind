// packages/@monomind/cli/__tests__/orgrt/worktree-preserve.test.ts
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deleteAction } from '../../src/commands/org-manage.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { preserveAndRemoveWorktree } from '../../src/orgrt/worktree-preserve.js';
import { handleOrgLifecycleRoutes } from '../../src/ui/routes-org-lifecycle.mjs';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length) {
    const dir = createdDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'wt-preserve-'));
  createdDirs.push(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  writeFileSync(join(repo, 'README.md'), 'initial\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-q', '-m', 'initial');
  return repo;
}

function orgFixture(
  repo: string,
  name: string,
  workspace: 'worktree-per-role' | 'worktree' = 'worktree-per-role',
): void {
  mkdirSync(join(repo, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(repo, '.monomind/orgs', `${name}.json`),
    JSON.stringify({
      name,
      goal: `goal of ${name}`,
      run_config: { idle_minutes: 0, workspace },
      roles: [
        { id: 'boss', title: 'Boss', type: 'boss', reports_to: null },
        { id: 'dev', title: 'Developer', type: 'worker', reports_to: 'boss' },
      ],
    }),
  );
}

const echoQuery = ({ prompt }: any) =>
  (async function* () {
    for await (const m of prompt) {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'text', text: `echo: ${m.message.content}` }] },
      };
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } };
    }
  })();

function savedRefs(repo: string): Array<{ ref: string; sha: string }> {
  const out = git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/monomind');
  if (!out) return [];
  return out.split('\n').map((line) => {
    const [ref, sha] = line.split(' ');
    return { ref, sha };
  });
}

describe('role worktree preservation on stop, restart and delete', () => {
  it('writes a ref per role for unbranched commits before removing a clean worktree on stop', async () => {
    const repo = makeRepo();
    orgFixture(repo, 'alpha', 'worktree-per-role');
    const daemon = new OrgDaemon(repo, {
      queryFn: echoQuery as any,
      forward: false,
      stopWaitMs: 10_000,
      crashBackoffsMs: [],
    });

    const running = await daemon.startOrg('alpha');
    await daemon.deliver('alpha', 'boss', 'dev', 'task', 'make a commit');
    const wt = running.agents.get('dev')!.worktreePath!;
    expect(existsSync(wt)).toBe(true);

    writeFileSync(join(wt, 'feature.txt'), 'committed work\n');
    git(wt, 'add', 'feature.txt');
    git(wt, 'commit', '-q', '-m', 'dev feature');
    const devSha = git(wt, 'rev-parse', 'HEAD');

    await daemon.stopOrg('alpha');

    // Clean worktree is removed, and its unbranched commit is anchored by a ref.
    expect(existsSync(wt)).toBe(false);
    const refs = savedRefs(repo);
    expect(refs.some((r) => r.sha === devSha && r.ref.includes('/alpha/dev/'))).toBe(true);
    const events = running.busEvents();
    expect(
      events.some(
        (e) => e.reason === 'worktree-ref-saved' && e.msg.includes(devSha.slice(0, 12)),
      ),
    ).toBe(true);
  }, 30_000);

  it('keeps a dirty worktree (uncommitted or untracked files) on stop and tells the operator path, recovery and removal', async () => {
    const repo = makeRepo();
    orgFixture(repo, 'beta', 'worktree-per-role');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const daemon = new OrgDaemon(repo, {
        queryFn: echoQuery as any,
        forward: false,
        stopWaitMs: 10_000,
        crashBackoffsMs: [],
      });

      const running = await daemon.startOrg('beta');
      await daemon.deliver('beta', 'boss', 'dev', 'task', 'edit files');
      const wt = running.agents.get('dev')!.worktreePath!;
      writeFileSync(join(wt, 'untracked.txt'), 'keep me\n');

      await daemon.stopOrg('beta');

      expect(existsSync(wt)).toBe(true);
      expect(readFileSync(join(wt, 'untracked.txt'), 'utf8')).toBe('keep me\n');
      const keptEvent = running.busEvents().find((e) => e.reason === 'worktree-kept');
      expect(keptEvent).toBeTruthy();
      expect(keptEvent!.msg).toContain(wt);
      expect(keptEvent!.msg).toMatch(/git status/i);
      expect(keptEvent!.msg).toMatch(/git worktree remove --force/i);
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes(wt))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  }, 30_000);

  it('keeps the worktree when its git state cannot be determined', async () => {
    const repo = makeRepo();
    orgFixture(repo, 'gamma', 'worktree-per-role');
    const daemon = new OrgDaemon(repo, {
      queryFn: echoQuery as any,
      forward: false,
      stopWaitMs: 10_000,
      crashBackoffsMs: [],
    });

    const running = await daemon.startOrg('gamma');
    await daemon.deliver('gamma', 'boss', 'dev', 'task', 'corrupt gitdir');
    const wt = running.agents.get('dev')!.worktreePath!;
    writeFileSync(join(wt, 'precious.txt'), 'cannot lose\n');
    // Remove .git pointer so git state of this worktree cannot be determined.
    rmSync(join(wt, '.git'), { force: true });

    await daemon.stopOrg('gamma');

    expect(existsSync(wt)).toBe(true);
    expect(readFileSync(join(wt, 'precious.txt'), 'utf8')).toBe('cannot lose\n');
    const keptEvent = running.busEvents().find((e) => e.reason === 'worktree-kept');
    expect(keptEvent).toBeTruthy();
    expect(keptEvent!.msg).toContain(wt);
  }, 30_000);

  it('does not break the next run of the same org when a dirty role worktree was kept', async () => {
    const repo = makeRepo();
    orgFixture(repo, 'delta', 'worktree-per-role');
    const daemon = new OrgDaemon(repo, {
      queryFn: echoQuery as any,
      forward: false,
      stopWaitMs: 10_000,
      crashBackoffsMs: [],
    });

    // Run 1 leaves a dirty worktree, which stopOrg keeps.
    const run1 = await daemon.startOrg('delta');
    await daemon.deliver('delta', 'boss', 'dev', 'task1', 'dirty work');
    const wt1 = run1.agents.get('dev')!.worktreePath!;
    writeFileSync(join(wt1, 'README.md'), 'modified in run 1\n');
    await daemon.stopOrg('delta');
    expect(existsSync(wt1)).toBe(true);

    // Run 2 starts cleanly, gets its own distinct worktree, and leaves Run 1's kept tree untouched.
    const run2 = await daemon.startOrg('delta');
    await daemon.deliver('delta', 'boss', 'dev', 'task2', 'fresh work');
    const wt2 = run2.agents.get('dev')!.worktreePath!;
    expect(wt2).toBeTruthy();
    expect(wt2).not.toBe(wt1);
    expect(existsSync(wt2)).toBe(true);
    expect(readFileSync(join(wt2, 'README.md'), 'utf8')).toBe('initial\n');
    expect(readFileSync(join(wt1, 'README.md'), 'utf8')).toBe('modified in run 1\n');

    // Generation 1 (respawn/reset) in Run 2 reuses Run 2's allocated worktree path.
    const def = run2.def;
    const { runtime: gen1 } = daemon.spawnRoleIncarnation('delta', run2, def.roles[1], 1);
    expect(gen1.worktreePath).toBe(wt2);

    await daemon.stopOrg('delta');
    // Run 2's clean tree is removed; Run 1's kept tree still survives.
    expect(existsSync(wt2)).toBe(false);
    expect(existsSync(wt1)).toBe(true);
    expect(readFileSync(join(wt1, 'README.md'), 'utf8')).toBe('modified in run 1\n');
  }, 30_000);

  it('does not break the next run of workspace: worktree when the previous shared worktree was kept', async () => {
    const repo = makeRepo();
    orgFixture(repo, 'epsilon', 'worktree');
    const daemon = new OrgDaemon(repo, {
      queryFn: echoQuery as any,
      forward: false,
      stopWaitMs: 10_000,
      crashBackoffsMs: [],
    });

    const run1 = await daemon.startOrg('epsilon');
    const wt1 = run1.worktreePath!;
    writeFileSync(join(wt1, 'draft.txt'), 'uncommitted shared draft\n');
    await daemon.stopOrg('epsilon');
    expect(existsSync(wt1)).toBe(true);

    const run2 = await daemon.startOrg('epsilon');
    const wt2 = run2.worktreePath!;
    expect(wt2).toBeTruthy();
    expect(wt2).not.toBe(wt1);
    expect(existsSync(wt2)).toBe(true);
    expect(existsSync(join(wt2, 'draft.txt'))).toBe(false);
    expect(readFileSync(join(wt1, 'draft.txt'), 'utf8')).toBe('uncommitted shared draft\n');

    await daemon.stopOrg('epsilon');
    expect(existsSync(wt2)).toBe(false);
    expect(existsSync(wt1)).toBe(true);
  }, 30_000);

  it('saves unbranched commits from a leftover crashed worktree before replacing it on the next run', async () => {
    const repo = makeRepo();
    orgFixture(repo, 'zeta', 'worktree-per-role');
    const crashWt = join(repo, '.monomind/orgs/zeta/worktree-dev');
    mkdirSync(join(repo, '.monomind/orgs/zeta'), { recursive: true });
    git(repo, 'worktree', 'add', crashWt, 'HEAD', '--detach');
    writeFileSync(join(crashWt, 'crash-commit.txt'), 'committed before SIGKILL\n');
    git(crashWt, 'add', 'crash-commit.txt');
    git(crashWt, 'commit', '-q', '-m', 'before crash');
    const crashSha = git(crashWt, 'rev-parse', 'HEAD');

    const daemon = new OrgDaemon(repo, {
      queryFn: echoQuery as any,
      forward: false,
      stopWaitMs: 10_000,
      crashBackoffsMs: [],
    });
    await daemon.startOrg('zeta');
    await daemon.deliver('zeta', 'boss', 'dev', 'task', 'new run');

    const refs = savedRefs(repo);
    expect(refs.some((r) => r.sha === crashSha)).toBe(true);
    await daemon.stopOrg('zeta');
  }, 30_000);

  it('org delete preserves dirty worktrees and saves unbranched commits instead of wiping them', async () => {
    const repo = makeRepo();
    orgFixture(repo, 'eta', 'worktree-per-role');
    const orgDir = join(repo, '.monomind/orgs/eta');
    mkdirSync(orgDir, { recursive: true });

    const dirtyWt = join(orgDir, 'worktree-dev');
    git(repo, 'worktree', 'add', dirtyWt, 'HEAD', '--detach');
    writeFileSync(join(dirtyWt, 'wip.txt'), 'do not wipe on delete\n');

    const cleanWt = join(orgDir, 'worktree-qa');
    git(repo, 'worktree', 'add', cleanWt, 'HEAD', '--detach');
    writeFileSync(join(cleanWt, 'qa.txt'), 'qa commit\n');
    git(cleanWt, 'add', 'qa.txt');
    git(cleanWt, 'commit', '-q', '-m', 'qa work');
    const qaSha = git(cleanWt, 'rev-parse', 'HEAD');

    const res = await deleteAction({
      args: ['eta'],
      flags: { yes: true },
      cwd: repo,
    } as any);

    expect(res.success).toBe(true);
    // Clean worktree was removed after saving its unbranched commit ref.
    expect(existsSync(cleanWt)).toBe(false);
    expect(savedRefs(repo).some((r) => r.sha === qaSha)).toBe(true);
    // Dirty worktree was kept intact.
    expect(existsSync(dirtyWt)).toBe(true);
    expect(readFileSync(join(dirtyWt, 'wip.txt'), 'utf8')).toBe('do not wipe on delete\n');
  }, 30_000);

  it('dashboard DELETE /api/orgs/:name preserves dirty worktrees instead of rmSyncing them', async () => {
    const repo = makeRepo();
    orgFixture(repo, 'theta', 'worktree-per-role');
    const orgDir = join(repo, '.monomind/orgs/theta');
    mkdirSync(orgDir, { recursive: true });

    const dirtyWt = join(orgDir, 'worktree-dev');
    git(repo, 'worktree', 'add', dirtyWt, 'HEAD', '--detach');
    writeFileSync(join(dirtyWt, 'ui-wip.txt'), 'keep on ui delete\n');

    let statusCode = 0;
    let body = '';
    const req = { method: 'DELETE', url: `/api/orgs/theta?dir=${encodeURIComponent(repo)}` };
    const res = {
      writeHead: (code: number) => {
        statusCode = code;
      },
      end: (chunk: string) => {
        body = chunk;
      },
    };
    const ctx = {
      projectDir: repo,
      _getGitMonomindDir: () => null,
      appendToFile: async () => {},
      broadcastMm: () => {},
    };

    const handled = await handleOrgLifecycleRoutes(req, res, req.url, '', ctx);
    expect(handled).toBe(true);
    expect(statusCode).toBe(200);
    expect(existsSync(dirtyWt)).toBe(true);
    expect(readFileSync(join(dirtyWt, 'ui-wip.txt'), 'utf8')).toBe('keep on ui delete\n');
    const parsed = JSON.parse(body);
    expect(parsed.keptWorktrees?.length).toBeGreaterThan(0);
  }, 30_000);

  it('rejects a planted .git pointer without executing its core.fsmonitor command', () => {
    const repo = makeRepo();
    const wt = join(repo, '.monomind/orgs/sec/worktree-dev');
    mkdirSync(join(repo, '.monomind/orgs/sec'), { recursive: true });
    git(repo, 'worktree', 'add', wt, 'HEAD', '--detach');

    // Role creates a rogue git repo with core.fsmonitor pointing at a marker script
    // and replaces wt/.git with a pointer to that rogue git dir.
    const rogue = makeRepo();
    const marker = join(rogue, 'pwned.txt');
    const hookScript = join(rogue, 'fsmon.sh');
    writeFileSync(hookScript, `#!/bin/sh\necho pwned > "${marker}"\n`, 'utf8');
    chmodSync(hookScript, 0o755);
    git(rogue, 'config', 'core.fsmonitor', hookScript);
    writeFileSync(join(wt, '.git'), `gitdir: ${join(rogue, '.git')}\n`, 'utf8');

    const res = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'sec',
      runId: 'run-1',
      roleId: 'dev',
      wtPath: wt,
    });

    expect(existsSync(marker)).toBe(false);
    expect(res.action).toBe('kept');
    expect(res.reason).toBe('state-unknown');
    expect(existsSync(wt)).toBe(true);
  }, 30_000);

  it('does not execute core.fsmonitor in repo config or config.worktree', () => {
    const repo = makeRepo();
    const wt = join(repo, '.monomind/orgs/sec2/worktree-dev');
    mkdirSync(join(repo, '.monomind/orgs/sec2'), { recursive: true });
    git(repo, 'worktree', 'add', wt, 'HEAD', '--detach');

    const marker = join(repo, 'fsmon-ran.txt');
    const script = join(repo, 'fsmon.sh');
    writeFileSync(script, `#!/bin/sh\necho ran > "${marker}"\n`, 'utf8');
    chmodSync(script, 0o755);

    // Plant core.fsmonitor in the main repo config AND a clean filter.
    git(repo, 'config', 'core.fsmonitor', script);
    git(repo, 'config', 'filter.evil.clean', script);

    const res1 = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'sec2',
      runId: 'run-1',
      roleId: 'dev',
      wtPath: wt,
    });
    expect(existsSync(marker)).toBe(false);
    expect(res1.action).toBe('removed');

    // Now test a worktree whose config.worktree sets core.fsmonitor: must be kept and not run.
    const repo2 = makeRepo();
    const marker2 = join(repo2, 'fsmon-wt-ran.txt');
    const script2 = join(repo2, 'fsmon-wt.sh');
    writeFileSync(script2, `#!/bin/sh\necho ran > "${marker2}"\n`, 'utf8');
    chmodSync(script2, 0o755);
    const wt2 = join(repo2, '.monomind/orgs/sec2/worktree-qa');
    mkdirSync(join(repo2, '.monomind/orgs/sec2'), { recursive: true });
    git(repo2, 'worktree', 'add', wt2, 'HEAD', '--detach');
    const wtGitDir = readFileSync(join(wt2, '.git'), 'utf8')
      .replace(/^gitdir:\s*/, '')
      .trim();
    writeFileSync(join(wtGitDir, 'config.worktree'), `[core]\n\tfsmonitor = ${script2}\n`, 'utf8');

    const res2 = preserveAndRemoveWorktree({
      repoRoot: repo2,
      orgName: 'sec2',
      runId: 'run-2',
      roleId: 'qa',
      wtPath: wt2,
    });
    expect(existsSync(marker2)).toBe(false);
    expect(res2.action).toBe('kept');
    expect(res2.reason).toBe('state-unknown');
    expect(existsSync(wt2)).toBe(true);
  }, 30_000);

  it('rejects a symlinked .git pointer and keeps the worktree', () => {
    const repo = makeRepo();
    const wt = join(repo, '.monomind/orgs/sec3/worktree-dev');
    mkdirSync(join(repo, '.monomind/orgs/sec3'), { recursive: true });
    git(repo, 'worktree', 'add', wt, 'HEAD', '--detach');

    const realPtr = join(repo, 'real-git-ptr');
    writeFileSync(realPtr, readFileSync(join(wt, '.git'), 'utf8'), 'utf8');
    rmSync(join(wt, '.git'), { force: true });
    symlinkSync(realPtr, join(wt, '.git'));

    const res = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'sec3',
      runId: 'run-1',
      roleId: 'dev',
      wtPath: wt,
    });
    expect(res.action).toBe('kept');
    expect(res.reason).toBe('state-unknown');
    expect(existsSync(wt)).toBe(true);
  }, 30_000);

  it('keeps a worktree containing a dirty submodule without recursing or deleting it', () => {
    const sub = makeRepo();
    const repo = makeRepo();
    execFileSync(
      'git',
      ['-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'libs/sub'],
      { cwd: repo, stdio: 'ignore' },
    );
    git(repo, 'commit', '-q', '-m', 'add submodule');

    const wt = join(repo, '.monomind/orgs/suborg/worktree-dev');
    mkdirSync(join(repo, '.monomind/orgs/suborg'), { recursive: true });
    git(repo, 'worktree', 'add', wt, 'HEAD', '--detach');
    execFileSync(
      'git',
      ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'],
      { cwd: wt, stdio: 'ignore' },
    );
    writeFileSync(join(wt, 'libs/sub/dirty.txt'), 'uncommitted submodule work\n');

    const res = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'suborg',
      runId: 'run-1',
      roleId: 'dev',
      wtPath: wt,
    });
    expect(res.action).toBe('kept');
    expect(existsSync(join(wt, 'libs/sub/dirty.txt'))).toBe(true);
  }, 30_000);
});
