import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrgBus } from '../../src/orgrt/bus.js';
import { CHECKPOINT_VERSION, generateChecksum } from '../../src/orgrt/checkpoint.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import type { RunningOrg } from '../../src/orgrt/daemon-types.js';
import { UNPRICED_RUNNERS } from '../../src/orgrt/documents/section-budget-findings.js';
import {
  acquireReleaseLock,
  releaseReleaseLock,
  snapshotOriginState,
  startOriginDriftWatch,
} from '../../src/orgrt/release-guard.js';
import { finishOriginDrift } from '../../src/orgrt/release-guard-cleanup.js';
import { summarizeRun } from '../../src/orgrt/reporting.js';
import { UNPRICED_RUNTIMES } from '../../src/orgrt/runner-specs.js';
import { TaskDag } from '../../src/orgrt/task-dag.js';
import { type BusEvent, OrgDefSchema } from '../../src/orgrt/types.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'release-edges-'));
  temps.push(dir);
  const repo = join(dir, 'repo');
  const lockRoot = join(dir, 'locks');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  mkdirSync(join(repo, 'scripts'));
  for (const f of ['release-lock.mjs', 'tag-release.mjs'])
    copyFileSync(join(repoRoot, 'scripts', f), join(repo, 'scripts', f));
  return { dir, repo, lockRoot };
}

const env = (lockRoot: string, extra: Record<string, string> = {}) => {
  const e: NodeJS.ProcessEnv = { ...process.env, MONOMIND_RELEASE_LOCK_ROOT: lockRoot };
  delete e.MONOMIND_ORG_RUN;
  delete e.MONOMIND_IGNORE_RELEASE_LOCK;
  return { ...e, ...extra };
};

const status = (repo: string, lockRoot: string) =>
  spawnSync(process.execPath, ['scripts/release-lock.mjs', 'status'], {
    cwd: repo,
    env: env(lockRoot),
    encoding: 'utf8',
  });

describe('release lock edges', () => {
  it('release-lock.mjs sees a lock as held before the run emitted any event', () => {
    const { repo, lockRoot } = makeRepo();
    expect(acquireReleaseLock(repo, 'release', 'run-A', { lockRoot }).ok).toBe(true);
    expect(status(repo, lockRoot).status).toBe(3);
    releaseReleaseLock(repo, 'run-A', { lockRoot });
  });

  it('a resumed run is not stale because of its earlier org-stopped event', () => {
    const { repo, lockRoot } = makeRepo();
    const runDir = join(repo, '.monomind', 'orgs', 'release', 'run-A');
    mkdirSync(runDir, { recursive: true });
    appendFileSync(
      join(runDir, 'bus.jsonl'),
      `${JSON.stringify({ ts: Date.now() - 60_000, type: 'status', reason: 'org-stopped' })}\n`,
    );
    expect(acquireReleaseLock(repo, 'release', 'run-A', { lockRoot }).ok).toBe(true);
    expect(acquireReleaseLock(repo, 'release', 'run-B', { lockRoot }).ok).toBe(false);
    expect(status(repo, lockRoot).status).toBe(3);
    releaseReleaseLock(repo, 'run-A', { lockRoot });
  });

  it('re-acquiring the same run from a new process records the new pid', () => {
    const { repo, lockRoot } = makeRepo();
    const first = acquireReleaseLock(repo, 'release', 'run-A', { lockRoot, pid: 999_999_999 });
    acquireReleaseLock(repo, 'release', 'run-A', { lockRoot });
    const info = JSON.parse(readFileSync(join(first.lockDir as string, 'info.json'), 'utf8'));
    expect(info.pid).toBe(process.pid);
    releaseReleaseLock(repo, 'run-A', { lockRoot });
  });

  it('startOrg refuses a release org while another run holds the lock', async () => {
    const { repo, lockRoot } = makeRepo();
    vi.stubEnv('MONOMIND_RELEASE_LOCK_ROOT', lockRoot);
    mkdirSync(join(repo, '.monomind', 'orgs'), { recursive: true });
    writeFileSync(
      join(repo, '.monomind', 'orgs', 'release.json'),
      JSON.stringify({
        name: 'release',
        goal: 'g',
        roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
      }),
    );
    acquireReleaseLock(repo, 'release', 'run-other');
    const daemon = new OrgDaemon(repo, { forward: false });
    await expect(daemon.startOrg('release')).rejects.toThrow(/release lock is already held/);
    releaseReleaseLock(repo, 'run-other');
  });

  it('pre-push blocks main and v* pushes while held, except for the holding run', () => {
    const { repo, lockRoot } = makeRepo();
    acquireReleaseLock(repo, 'release', 'run-A', { lockRoot });
    const push = (ref: string, extra?: Record<string, string>) =>
      spawnSync('sh', [join(repoRoot, '.githooks', 'pre-push')], {
        cwd: repo,
        env: env(lockRoot, extra),
        input: `${ref} 1111 ${ref} 0000\n`,
        encoding: 'utf8',
      }).status;
    expect(push('refs/heads/main')).toBe(3);
    expect(push('refs/tags/v1.0.0')).toBe(3);
    expect(push('refs/heads/topic')).toBe(0);
    expect(push('refs/heads/main', { MONOMIND_ORG_RUN: 'run-A' })).toBe(0);
    releaseReleaseLock(repo, 'run-A', { lockRoot });
  });

  it('tag-release.mjs refuses while held, except for the holding run', () => {
    const { repo, lockRoot } = makeRepo();
    acquireReleaseLock(repo, 'release', 'run-A', { lockRoot });
    const tag = (extra?: Record<string, string>) =>
      spawnSync(process.execPath, ['scripts/tag-release.mjs'], {
        cwd: repo,
        env: env(lockRoot, extra),
        encoding: 'utf8',
      });
    expect(tag().status).toBe(3);
    expect(tag({ MONOMIND_ORG_RUN: 'run-A' }).stderr).not.toContain('release lock is active');
    releaseReleaseLock(repo, 'run-A', { lockRoot });
  });

  it('refuses a fresh start BEFORE clearing pending approvals and questions', async () => {
    const { repo, lockRoot } = makeRepo();
    vi.stubEnv('MONOMIND_RELEASE_LOCK_ROOT', lockRoot);
    const orgDir = join(repo, '.monomind', 'orgs', 'release');
    mkdirSync(orgDir, { recursive: true });
    writeFileSync(
      join(repo, '.monomind', 'orgs', 'release.json'),
      JSON.stringify({
        name: 'release',
        goal: 'g',
        roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
      }),
    );
    const approvalsPath = join(orgDir, 'approvals.json');
    const questionsPath = join(orgDir, 'questions.json');
    writeFileSync(
      approvalsPath,
      JSON.stringify({
        approvals: [{ id: 'a1', role: 'boss', action: 'Bash', detail: 'npm publish', approved: null }],
      }),
    );
    writeFileSync(
      questionsPath,
      JSON.stringify({
        questions: [{ questionId: 'q1', role: 'boss', question: 'ship?', answer: null, blocking: true }],
      }),
    );

    acquireReleaseLock(repo, 'release', 'run-live');
    const daemon = new OrgDaemon(repo, { forward: false });
    await expect(daemon.startOrg('release')).rejects.toThrow(/release lock is already held/);

    expect(JSON.parse(readFileSync(approvalsPath, 'utf8')).approvals).toHaveLength(1);
    expect(JSON.parse(readFileSync(questionsPath, 'utf8')).questions).toHaveLength(1);
    releaseReleaseLock(repo, 'run-live');
  });

  it('flips runtime.json out of stopped before publishing the lock on resume (and restores on failed start)', async () => {
    const { repo, lockRoot } = makeRepo();
    vi.stubEnv('MONOMIND_RELEASE_LOCK_ROOT', lockRoot);
    const runId = 'run-20261222000000-prev';
    const orgDir = join(repo, '.monomind', 'orgs', 'release');
    const runDir = join(orgDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(repo, '.monomind', 'orgs', 'release.json'),
      JSON.stringify({
        name: 'release',
        goal: 'g',
        roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
      }),
    );
    const busPath = join(runDir, 'bus.jsonl');
    writeFileSync(
      busPath,
      `${JSON.stringify({ ts: Date.now() - 3_600_000, type: 'status', reason: 'org-stopped' })}\n`,
    );
    const oldTime = new Date(Date.now() - 3_600_000);
    utimesSync(busPath, oldTime, oldTime);

    const baseCp = {
      version: CHECKPOINT_VERSION,
      orgName: 'release',
      runId,
      timestamp: Date.now(),
      status: 'stopped' as const,
      roleState: {},
      tasks: [],
    };
    const rtPath = join(orgDir, 'runtime.json');
    writeFileSync(
      rtPath,
      JSON.stringify({
        status: 'stopped',
        run: runId,
        pid: 999_999_999,
        updated: new Date(Date.now() - 3_600_000).toISOString(),
        closedBy: 'idle-stop',
        checkpoint: { ...baseCp, checksum: generateChecksum(baseCp) },
      }),
    );

    const daemon = new OrgDaemon(repo, { forward: false });
    let observedStatus: string | undefined;
    let contenderOk: boolean | undefined;
    let scriptStatus: number | undefined;
    vi.spyOn(daemon, 'workspaceSetting').mockImplementation(() => {
      observedStatus = JSON.parse(readFileSync(rtPath, 'utf8')).status;
      contenderOk = acquireReleaseLock(repo, 'release', 'run-contender').ok;
      scriptStatus = status(repo, lockRoot).status ?? undefined;
      throw new Error('simulated failure after lock acquire');
    });

    await expect(daemon.startOrg('release', undefined, { resume: true })).rejects.toThrow(
      /simulated failure after lock acquire/,
    );

    expect(observedStatus).toBe('running');
    expect(contenderOk).toBe(false);
    expect(scriptStatus).toBe(3);

    // Failed start must release the lock and restore runtime.json so --resume stays usable
    expect(status(repo, lockRoot).status).toBe(0);
    const afterFail = JSON.parse(readFileSync(rtPath, 'utf8'));
    expect(afterFail.status).toBe('stopped');
    expect(afterFail.checkpoint?.runId).toBe(runId);
  });

  it('rolls back when publishing the lock fails after beforePublish ran', () => {
    const { repo, lockRoot } = makeRepo();
    const calls: string[] = [];
    expect(() =>
      acquireReleaseLock(repo, 'release', 'run-A', {
        lockRoot,
        beforePublish: () => {
          calls.push('publish');
          throw new Error('disk full');
        },
        onRollback: () => calls.push('rollback'),
      }),
    ).toThrow(/disk full/);
    expect(calls).toEqual(['publish', 'rollback']);
    expect(status(repo, lockRoot).status).toBe(0);
  });
});

describe('origin drift watch edges', () => {
  it('runs CLEAN UP (removes/lists release worktrees, releases lock) and emits org_complete partial/external on origin drift', async () => {
    const { dir, repo, lockRoot } = makeRepo();
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
        { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');

    const srcWt = join(repo, '.monomind', 'orgs', 'release', 'work', 'src');
    const docsWt = join(repo, '.monomind', 'orgs', 'release', 'work', 'docs');
    const siblingWt = join(dir, 'user-worktree');
    mkdirSync(join(repo, '.monomind', 'orgs', 'release', 'work'), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', 'release/2.34.0', srcWt, 'HEAD');
    git(repo, 'worktree', 'add', '-q', '-b', 'release/2.34.0-docs', docsWt, 'HEAD');
    git(repo, 'worktree', 'lock', '--reason', 'busy', docsWt);
    git(repo, 'worktree', 'add', '-q', '-b', 'user-branch', siblingWt, 'HEAD');

    const runId = 'run-drift-cleanup';
    expect(acquireReleaseLock(repo, 'release', runId, { lockRoot }).ok).toBe(true);
    expect(status(repo, lockRoot).status).toBe(3);

    const bus = new OrgBus('release', runId, join(repo, '.monomind', 'orgs', 'release', runId));
    const events: BusEvent[] = [];
    bus.subscribe((e) => events.push(e));
    const def = OrgDefSchema.parse({
      name: 'release',
      goal: 'release',
      roles: [{ id: 'release-captain', title: 'Captain', type: 'boss', reports_to: null }],
    });
    const running = { def, run: runId, bus, bossRoleId: 'release-captain' } as unknown as RunningOrg;
    // As stopOrg does once the roles have ended; before that nothing is removed.
    const stopOrg = vi.fn(async () => {
      expect(existsSync(srcWt)).toBe(true);
      finishOriginDrift(repo, 'release', running, false);
    });
    let call = 0;
    const stop = startOriginDriftWatch(
      { root: repo, stopOrg } as unknown as OrgDaemon,
      'release',
      running,
      {
        intervalMs: 15,
        lockRoot,
        probe: () => ({
          mainSha: '1111111111111111111111111111111111111111',
          versionTags: call++ === 0 ? new Set(['v2.32.0']) : new Set(['v2.32.0', 'v2.33.0']),
        }),
      },
    );

    await new Promise((r) => setTimeout(r, 120));
    stop?.();
    await bus.seal();

    // Removable release worktree removed; locked release worktree listed; sibling untouched
    expect(existsSync(srcWt)).toBe(false);
    expect(existsSync(docsWt)).toBe(true);
    expect(existsSync(siblingWt)).toBe(true);

    // Release lock was released
    expect(status(repo, lockRoot).status).toBe(0);

    // org_complete semantics recorded with outcome=partial, blocker=external, naming the tag & worktrees
    const summary = summarizeRun(events);
    expect(summary.outcome?.status).toBe('partial');
    expect(summary.blocker).toBe('external');
    expect(summary.blockerDetail).toContain('v2.33.0');
    expect(summary.outcome?.summary).toContain('v2.33.0');
    expect(summary.outcome?.summary).toContain('src');
    expect(summary.outcome?.summary).toContain('docs');
    expect(stopOrg).toHaveBeenCalledWith('release', { closedBy: 'origin-drift' });
  });
  it('snapshotOriginState does not block the daemon (returns a promise)', async () => {
    const { repo } = makeRepo();
    const p = snapshotOriginState(repo);
    expect(p).toBeInstanceOf(Promise);
    expect(await p).toBeNull();
  });

  it.each(['failed', 'blocked'] as const)(
    'does not stop the run once its PUBLISH task is %s',
    async (state) => {
      const dir = mkdtempSync(join(tmpdir(), 'release-publish-'));
      temps.push(dir);
      const bus = new OrgBus('release', 'run-p', dir);
      const def = OrgDefSchema.parse({
        name: 'release',
        goal: 'g',
        roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
      });
      const stopOrg = vi.fn().mockResolvedValue(undefined);
      const taskDag = {
        all: () => [{ id: 't1', title: 'PUBLISH r1 1.0.0', status: state }],
      } as unknown as TaskDag;
      let call = 0;
      const stop = startOriginDriftWatch(
        { root: dir, stopOrg } as unknown as OrgDaemon,
        'release',
        { def, bus, taskDag } as unknown as RunningOrg,
        {
          intervalMs: 10,
          probe: () => ({ mainSha: String(call++), versionTags: new Set<string>() }),
        },
      );
      await new Promise((r) => setTimeout(r, 60));
      stop?.();
      expect(stopOrg).not.toHaveBeenCalled();
      await bus.seal();
    },
  );

  it('does not stop the run when a PUBLISH task was cancelled after starting, even if no check ran while active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-publish-cancel-started-'));
    temps.push(dir);
    const bus = new OrgBus('release', 'run-pcs', dir);
    const def = OrgDefSchema.parse({
      name: 'release',
      goal: 'g',
      roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
    });
    const stopOrg = vi.fn().mockResolvedValue(undefined);
    const taskDag = new TaskDag();
    const pub = taskDag.add('PUBLISH r1 2.38.0', 'boss');
    taskDag.markRunning(pub.id);
    taskDag.cancel(pub.id, 'CI failed after push');

    let call = 0;
    const stop = startOriginDriftWatch(
      { root: dir, stopOrg } as unknown as OrgDaemon,
      'release',
      { def, bus, taskDag } as unknown as RunningOrg,
      {
        intervalMs: 10,
        probe: () => ({ mainSha: String(call++), versionTags: new Set<string>() }),
      },
    );
    await new Promise((r) => setTimeout(r, 60));
    stop?.();
    expect(stopOrg).not.toHaveBeenCalled();
    await bus.seal();
  });

  it('keeps ignoring origin drift for the rest of the run once PUBLISH was seen active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-publish-latch-'));
    temps.push(dir);
    const bus = new OrgBus('release', 'run-pl', dir);
    const def = OrgDefSchema.parse({
      name: 'release',
      goal: 'g',
      roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
    });
    const stopOrg = vi.fn().mockResolvedValue(undefined);
    let taskStatus: 'running' | 'cancelled' = 'running';
    const taskDag = {
      all: () => [{ id: 't1', title: 'PUBLISH r1 2.38.0', status: taskStatus }],
    } as unknown as TaskDag;

    let call = 0;
    const stop = startOriginDriftWatch(
      { root: dir, stopOrg } as unknown as OrgDaemon,
      'release',
      { def, bus, taskDag } as unknown as RunningOrg,
      {
        intervalMs: 10,
        probe: () => ({ mainSha: String(call++), versionTags: new Set<string>() }),
      },
    );
    await new Promise((r) => setTimeout(r, 25));
    taskStatus = 'cancelled';
    await new Promise((r) => setTimeout(r, 45));
    stop?.();
    expect(stopOrg).not.toHaveBeenCalled();
    await bus.seal();
  });

  it('still stops the run when a PUBLISH task was cancelled before it ever started', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-publish-cancel-unstarted-'));
    temps.push(dir);
    const bus = new OrgBus('release', 'run-pcu', dir);
    const def = OrgDefSchema.parse({
      name: 'release',
      goal: 'g',
      roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
    });
    const stopOrg = vi.fn().mockResolvedValue(undefined);
    const taskDag = new TaskDag();
    const pub = taskDag.add('PUBLISH r1 2.38.0', 'boss');
    taskDag.cancel(pub.id, 'cancelled before start');

    let call = 0;
    const stop = startOriginDriftWatch(
      { root: dir, stopOrg } as unknown as OrgDaemon,
      'release',
      { def, bus, taskDag } as unknown as RunningOrg,
      {
        intervalMs: 10,
        probe: () => ({ mainSha: String(call++), versionTags: new Set<string>() }),
      },
    );
    await new Promise((r) => setTimeout(r, 60));
    stop?.();
    expect(stopOrg).toHaveBeenCalledWith('release', { closedBy: 'origin-drift' });
    await bus.seal();
  });
});

it('the section budget list of unpriced runners matches the runner specs', () => {
  expect(UNPRICED_RUNNERS).toEqual(UNPRICED_RUNTIMES);
});
