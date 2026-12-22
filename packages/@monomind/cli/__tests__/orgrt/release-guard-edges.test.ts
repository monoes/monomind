import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrgBus } from '../../src/orgrt/bus.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import type { RunningOrg } from '../../src/orgrt/daemon-types.js';
import {
  acquireReleaseLock,
  releaseReleaseLock,
  snapshotOriginState,
  startOriginDriftWatch,
} from '../../src/orgrt/release-guard.js';
import { UNPRICED_RUNNERS } from '../../src/orgrt/documents/section-budget-findings.js';
import { UNPRICED_RUNTIMES } from '../../src/orgrt/runner-specs.js';
import type { TaskDag } from '../../src/orgrt/task-dag.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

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
});

describe('origin drift watch edges', () => {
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
});

it('the section budget list of unpriced runners matches the runner specs', () => {
  expect(UNPRICED_RUNNERS).toEqual(UNPRICED_RUNTIMES);
});
