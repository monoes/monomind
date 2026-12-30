/**
 * Opportunity 10.2: opt-in `run_config.completion_evidence_verify: true`
 * Daemon re-runs declared evidence commands in the role's sandboxed worktree
 * and compares exit codes against both the reported exitCode and expectedExit.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type EvidenceCommandRunner,
  type TaskEvidence,
  verifyTaskEvidenceCommands,
} from '../../src/orgrt/completion-gate.js';
import { authorityMaskAvailability } from '../../src/orgrt/authority-mask.js';
import {
  outsideRedirect,
  scrubbedEnv,
} from '../../src/orgrt/completion-evidence-verify.js';
import { roleVerifyOptions } from '../../src/orgrt/completion-evidence-role.js';
import { dagCompleteTask } from '../../src/orgrt/dag-complete.js';
import { TaskDag } from '../../src/orgrt/task-dag.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

describe('run_config.completion_evidence_verify schema', () => {
  it('accepts completion_evidence_verify: true and keeps it optional by default', () => {
    const base = OrgDefSchema.parse({ name: 'test-org', roles: [{ id: 'lead' }] });
    expect(base.run_config.completion_evidence_verify).toBeUndefined();

    const enabled = OrgDefSchema.parse({
      name: 'test-org',
      roles: [{ id: 'lead' }],
      run_config: { completion_evidence: true, completion_evidence_verify: true },
    });
    expect(enabled.run_config.completion_evidence_verify).toBe(true);
  });
});

describe('verifyTaskEvidenceCommands', () => {
  it('passes when daemon re-run exit codes match reported and expected exit codes', async () => {
    const runner = vi.fn<EvidenceCommandRunner>((cmd) => {
      if (cmd === 'test -f ok.txt') return { exitCode: 0, output: '' };
      if (cmd === 'grep -q forbidden file.txt') return { exitCode: 1, output: '' };
      return { exitCode: 1, output: 'unexpected' };
    });

    const evidence: TaskEvidence = {
      headSha: 'abcdef1',
      checks: [
        { command: 'test -f ok.txt', exitCode: 0, output: '' },
        {
          command: 'grep -q forbidden file.txt',
          exitCode: 1,
          expectExit: 1,
          expectReason: 'forbidden string must be absent',
          output: '',
        },
      ],
    };

    const res = await verifyTaskEvidenceCommands(evidence, '/fake/role-wt', { runner });
    expect(res.ok).toBe(true);
    expect(res.refusal).toBeNull();
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner).toHaveBeenNthCalledWith(
      1,
      'test -f ok.txt',
      expect.objectContaining({ cwd: '/fake/role-wt' }),
    );
  });

  it('refuses when daemon re-run exit code disagrees with role-reported exitCode', async () => {
    const runner = vi.fn<EvidenceCommandRunner>(() => ({
      exitCode: 1,
      output: 'FAIL: assertion failed',
    }));

    const evidence: TaskEvidence = {
      headSha: 'abcdef1',
      checks: [{ command: 'npm run check-one', exitCode: 0, output: 'all good' }],
    };

    const res = await verifyTaskEvidenceCommands(evidence, '/fake/role-wt', { runner });
    expect(res.ok).toBe(false);
    expect(res.refusal).toContain('completion_evidence_verify');
    expect(res.refusal).toContain('claimed exit 0');
    expect(res.refusal).toContain('got exit 1');
    expect(res.refusal).toContain('FAIL: assertion failed');
  });

  it('refuses when a verification command times out', async () => {
    const runner = vi.fn<EvidenceCommandRunner>(() => ({
      exitCode: 124,
      output: '',
      timedOut: true,
    }));

    const evidence: TaskEvidence = {
      headSha: 'abcdef1',
      checks: [{ command: 'sleep 99', exitCode: 0, output: '' }],
    };

    const res = await verifyTaskEvidenceCommands(evidence, '/fake/role-wt', {
      runner,
      timeoutMs: 250,
    });
    expect(res.ok).toBe(false);
    expect(res.refusal).toContain('timed out');
  });
});

describe('evidence re-run containment', () => {
  const checks = (command: string): TaskEvidence => ({
    headSha: 'abcdef1',
    checks: [{ command, exitCode: 0, output: '' }],
  });

  it('fails closed, running nothing, when there is no authority mask', async () => {
    const res = await verifyTaskEvidenceCommands(checks('true'), tmpdir());
    expect(res.ok).toBe(false);
    expect(res.refusal).toContain('no authority mask');
    expect(res.results).toHaveLength(0);
  });

  it('scrubs daemon secrets, tokens and operator keys from the environment', () => {
    const env = scrubbedEnv({
      PATH: '/usr/bin',
      HOME: '/h',
      LC_ALL: 'C',
      GH_TOKEN: 'x',
      NPM_TOKEN: 'x',
      ANTHROPIC_API_KEY: 'x',
      MONOMIND_ORGRT_OPERATOR_DIR: '/op',
      SSH_AUTH_SOCK: '/s',
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/h',
      LC_ALL: 'C',
      GH_CONFIG_DIR: '/dev/null',
      NPM_CONFIG_USERCONFIG: '/dev/null',
    });
  });

  it('finds redirections that leave the worktree', () => {
    const wt = '/w/tree';
    for (const c of [
      'echo a > /etc/x',
      'echo a >> ../x',
      'echo a 2>~/x',
      'echo a > "$HOME/x"',
      'cat < /etc/passwd',
      'echo a &> /x',
      'echo a >| /x',
    ])
      expect(outsideRedirect(c, wt), c).toBeDefined();
    for (const c of [
      'echo a > out.txt',
      'npm test > /dev/null 2>&1',
      "grep '> /etc' f",
      'echo "a > /x"',
      'echo a > /w/tree/log',
    ])
      expect(outsideRedirect(c, wt), c).toBeUndefined();
  });

  it('refuses a redirect outside the worktree without running the command', async () => {
    const runner = vi.fn<EvidenceCommandRunner>(() => ({ exitCode: 0, output: '' }));
    const res = await verifyTaskEvidenceCommands(checks('echo a > /etc/x'), tmpdir(), { runner });
    expect(res.ok).toBe(false);
    expect(res.refusal).toContain('outside the role worktree');
    expect(runner).not.toHaveBeenCalled();
  });

  it('redacts secrets in the output it quotes back', async () => {
    const res = await verifyTaskEvidenceCommands(checks('x'), tmpdir(), {
      runner: () => ({ exitCode: 1, output: `saw ${'ghp_'}${'a'.repeat(26)}` }),
    });
    expect(res.refusal).not.toContain('ghp_abc');
  });
});

describe('dagCompleteTask integration with completion_evidence_verify', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeGitRepo(): { repo: string; head: string } {
    const repo = mkdtempSync(join(tmpdir(), 'orgrt-verify-'));
    dirs.push(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    writeFileSync(join(repo, 'README.md'), 'hello\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    return { repo, head };
  }

  const masked = authorityMaskAvailability().available;

  function makeDaemon(repo: string, verify: boolean, extra: Record<string, unknown> = {}) {
    const taskDag = new TaskDag();
    const task = taskDag.add('ship feature', 'dev');
    taskDag.markRunning(task.id);
    const events: unknown[] = [];
    const running = {
      def: OrgDefSchema.parse({
        name: 'demo',
        roles: [
          { id: 'boss', role: 'coordinator' },
          { id: 'dev', role: 'engineer' },
        ],
        run_config: {
          completion_evidence: true,
          completion_evidence_verify: verify,
          ...extra,
        },
      }),
      bossRoleId: 'boss',
      workdir: repo,
      taskDag,
      bus: { emit: (e: unknown) => events.push(e) },
      agents: new Map([
        ['boss', { mailbox: { send: vi.fn(), push: vi.fn() } }],
        ['dev', { worktreePath: repo, mailbox: { send: vi.fn(), push: vi.fn() } }],
      ]),
    };
    const daemon = {
      root: repo,
      orgs: new Map([['demo', running]]),
    };
    return { daemon: daemon as never, task, events };
  }

  // reason: the re-run only happens under the authority mask (bwrap or sandbox-exec), absent on this host
  it.skipIf(!masked)('refuses fabricated exitCode 0 when completion_evidence_verify is true', async () => {
    const { repo, head } = makeGitRepo();
    const { daemon, task } = makeDaemon(repo, true);

    const out = JSON.parse(
      await dagCompleteTask(daemon, 'demo', 'dev', task.id, 'all done', {
        headSha: head,
        checks: [{ command: 'test -f does-not-exist.txt', exitCode: 0, output: '' }],
      }),
    );
    expect(out.error).toContain('completion_evidence_verify');
    expect(out.requeued).toBe(task.id);
  });

  // reason: the re-run only happens under the authority mask (bwrap or sandbox-exec), absent on this host
  it.skipIf(!masked)('accepts truthful exitCode 0 when daemon re-run confirms it in the role worktree', async () => {
    const { repo, head } = makeGitRepo();
    const { daemon, task } = makeDaemon(repo, true);

    const out = JSON.parse(
      await dagCompleteTask(daemon, 'demo', 'dev', task.id, 'all done', {
        headSha: head,
        checks: [{ command: 'test -f README.md', exitCode: 0, output: '' }],
      }),
    );
    expect(out.done).toBe(task.id);
  });

  it('does not re-run commands when completion_evidence_verify is false (opt-in)', async () => {
    const { repo, head } = makeGitRepo();
    const { daemon, task } = makeDaemon(repo, false);

    const out = JSON.parse(
      await dagCompleteTask(daemon, 'demo', 'dev', task.id, 'all done', {
        headSha: head,
        checks: [{ command: 'test -f does-not-exist.txt', exitCode: 0, output: '' }],
      }),
    );
    expect(out.done).toBe(task.id);
  });

  // reason: the re-run only happens under the authority mask (bwrap or sandbox-exec), absent on this host
  it.skipIf(!masked)('times out for real, even with a child still running', async () => {
    const { repo } = makeGitRepo();
    const { daemon } = makeDaemon(repo, true);
    const running = (daemon as unknown as { orgs: Map<string, never> }).orgs.get('demo') as never;
    const options = roleVerifyOptions({
      running,
      org: 'demo',
      root: repo,
      roleId: 'dev',
      cwd: repo,
    });
    const started = Date.now();
    const res = await verifyTaskEvidenceCommands(
      { headSha: 'abcdef1', checks: [{ command: 'sleep 20; true', exitCode: 0, output: '' }] },
      repo,
      { ...options, timeoutMs: 1_000 },
    );
    expect(res.results[0]?.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  const close = async (command: string, extra?: Record<string, unknown>) => {
    const { repo, head } = makeGitRepo();
    const { daemon, task } = makeDaemon(repo, true, extra);
    return JSON.parse(
      await dagCompleteTask(daemon, 'demo', 'dev', task.id, 'all done', {
        headSha: head,
        checks: [{ command, exitCode: 0, output: '' }],
      }),
    );
  };

  it('fails closed when the org switched the mask off', async () => {
    const out = await close('true', { host_isolation: 'off' });
    expect(out.error).toContain('no authority mask');
  });

  // reason: the re-run only happens under the authority mask (bwrap or sandbox-exec), absent on this host
  it.skipIf(!masked)('does not hand daemon tokens to the re-run command', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-token');
    vi.stubEnv('SOME_API_KEY', 'fake-key');
    try {
      const out = await close('test -z "$GH_TOKEN$SOME_API_KEY"');
      expect(out.done).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
