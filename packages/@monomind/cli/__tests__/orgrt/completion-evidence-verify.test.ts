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
  it('passes when daemon re-run exit codes match reported and expected exit codes', () => {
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

    const res = verifyTaskEvidenceCommands(evidence, '/tmp/role-wt', { runner });
    expect(res.ok).toBe(true);
    expect(res.refusal).toBeNull();
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner).toHaveBeenNthCalledWith(
      1,
      'test -f ok.txt',
      expect.objectContaining({ cwd: '/tmp/role-wt' }),
    );
  });

  it('refuses when daemon re-run exit code disagrees with role-reported exitCode', () => {
    const runner = vi.fn<EvidenceCommandRunner>(() => ({
      exitCode: 1,
      output: 'FAIL: assertion failed',
    }));

    const evidence: TaskEvidence = {
      headSha: 'abcdef1',
      checks: [{ command: 'npm run check-one', exitCode: 0, output: 'all good' }],
    };

    const res = verifyTaskEvidenceCommands(evidence, '/tmp/role-wt', { runner });
    expect(res.ok).toBe(false);
    expect(res.refusal).toContain('completion_evidence_verify');
    expect(res.refusal).toContain('claimed exit 0');
    expect(res.refusal).toContain('got exit 1');
    expect(res.refusal).toContain('FAIL: assertion failed');
  });

  it('refuses when a verification command times out', () => {
    const runner = vi.fn<EvidenceCommandRunner>(() => ({
      exitCode: 124,
      output: '',
      timedOut: true,
    }));

    const evidence: TaskEvidence = {
      headSha: 'abcdef1',
      checks: [{ command: 'sleep 99', exitCode: 0, output: '' }],
    };

    const res = verifyTaskEvidenceCommands(evidence, '/tmp/role-wt', {
      runner,
      timeoutMs: 250,
    });
    expect(res.ok).toBe(false);
    expect(res.refusal).toContain('timed out');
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

  function makeDaemon(repo: string, verify: boolean) {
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
        },
      }),
      bossRoleId: 'boss',
      workdir: repo,
      taskDag,
      bus: { emit: (e: unknown) => events.push(e) },
      agents: new Map([
        ['boss', { mailbox: { send: vi.fn() } }],
        ['dev', { worktreePath: repo, mailbox: { send: vi.fn() } }],
      ]),
    };
    const daemon = {
      root: repo,
      orgs: new Map([['demo', running]]),
    };
    return { daemon: daemon as never, task, events };
  }

  it('refuses fabricated exitCode 0 when completion_evidence_verify is true', () => {
    const { repo, head } = makeGitRepo();
    const { daemon, task } = makeDaemon(repo, true);

    const out = JSON.parse(
      dagCompleteTask(daemon, 'demo', 'dev', task.id, 'all done', {
        headSha: head,
        checks: [{ command: 'test -f does-not-exist.txt', exitCode: 0, output: '' }],
      }),
    );
    expect(out.error).toContain('completion_evidence_verify');
    expect(out.requeued).toBe(task.id);
  });

  it('accepts truthful exitCode 0 when daemon re-run confirms it in the role worktree', () => {
    const { repo, head } = makeGitRepo();
    const { daemon, task } = makeDaemon(repo, true);

    const out = JSON.parse(
      dagCompleteTask(daemon, 'demo', 'dev', task.id, 'all done', {
        headSha: head,
        checks: [{ command: 'test -f README.md', exitCode: 0, output: '' }],
      }),
    );
    expect(out.done).toBe(task.id);
  });

  it('does not re-run commands when completion_evidence_verify is false (opt-in)', () => {
    const { repo, head } = makeGitRepo();
    const { daemon, task } = makeDaemon(repo, false);

    const out = JSON.parse(
      dagCompleteTask(daemon, 'demo', 'dev', task.id, 'all done', {
        headSha: head,
        checks: [{ command: 'test -f does-not-exist.txt', exitCode: 0, output: '' }],
      }),
    );
    expect(out.done).toBe(task.id);
  });
});
