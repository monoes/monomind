import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrgBus } from '../../src/orgrt/bus.js';
import type { OrgDaemon } from '../../src/orgrt/daemon.js';
import type { RunningOrg } from '../../src/orgrt/daemon-types.js';
import {
  acquireReleaseLock,
  detectOriginDrift,
  type OriginSnapshot,
  parseLsRemoteOutput,
  releaseReleaseLock,
  snapshotOriginState,
  startOriginDriftWatch,
} from '../../src/orgrt/release-guard.js';
import { TaskDag } from '../../src/orgrt/task-dag.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function makeGitRepoWithOrigin() {
  const dir = mkdtempSync(join(tmpdir(), 'release-guard-'));
  temps.push(dir);
  const bare = join(dir, 'origin.git');
  const peer = join(dir, 'peer');
  const local = join(dir, 'local');
  const lockRoot = join(dir, 'locks');
  mkdirSync(bare);
  git(bare, 'init', '--bare', '-q', '-b', 'main');
  git(dir, 'clone', '-q', bare, peer);
  git(peer, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(peer, 'tag', 'v2.32.0');
  git(peer, 'push', '-q', '-u', 'origin', 'main', '--tags');
  git(dir, 'clone', '-q', bare, local);
  return { dir, bare, peer, local, lockRoot };
}

describe('Finding 2: enforceable release lock and mid-run origin drift detection', () => {
  it('acquires, refuses a concurrent run, and releases the release lock', () => {
    const { local, lockRoot } = makeGitRepoWithOrigin();
    const first = acquireReleaseLock(local, 'release', 'run-A', { lockRoot });
    expect(first.ok).toBe(true);

    // Idempotent for the same run
    const same = acquireReleaseLock(local, 'release', 'run-A', { lockRoot });
    expect(same.ok).toBe(true);

    // Refuses a different concurrent run
    const second = acquireReleaseLock(local, 'release', 'run-B', { lockRoot });
    expect(second.ok).toBe(false);
    expect(second.holder).toContain('run-A');

    // Releasing lets a subsequent run acquire
    releaseReleaseLock(local, 'run-A', { lockRoot });
    const third = acquireReleaseLock(local, 'release', 'run-B', { lockRoot });
    expect(third.ok).toBe(true);
    releaseReleaseLock(local, 'run-B', { lockRoot });
  });

  it('parses ls-remote output and detects new release tags or moved origin/main', () => {
    const base = parseLsRemoteOutput(
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/main\n' +
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/tags/v2.32.0\n' +
        'cccccccccccccccccccccccccccccccccccccccc\trefs/tags/v2.32.0^{}\n',
    );
    expect(base.mainSha).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect([...base.versionTags]).toEqual(['v2.32.0']);

    const withTag: OriginSnapshot = {
      mainSha: base.mainSha,
      versionTags: new Set(['v2.32.0', 'v2.33.0']),
    };
    const tagDrift = detectOriginDrift(base, withTag);
    expect(tagDrift?.kind).toBe('new-tag');
    expect(tagDrift?.newTags).toEqual(['v2.33.0']);
    expect(tagDrift?.message).toContain('v2.33.0');

    const movedMain: OriginSnapshot = {
      mainSha: 'dddddddddddddddddddddddddddddddddddddddd',
      versionTags: new Set(['v2.32.0']),
    };
    const mainDrift = detectOriginDrift(base, movedMain);
    expect(mainDrift?.kind).toBe('main-moved');
    expect(mainDrift?.message).toContain('aaaaaaa');
    expect(mainDrift?.message).toContain('ddddddd');
  });

  it('snapshotOriginState detects a new tag pushed by another session to origin', async () => {
    const { peer, local } = makeGitRepoWithOrigin();
    const before = await snapshotOriginState(local);
    expect(before).not.toBeNull();
    expect(before?.versionTags.has('v2.32.0')).toBe(true);
    expect(before?.versionTags.has('v2.33.0')).toBe(false);

    // Another session tags and pushes v2.33.0
    git(peer, 'commit', '-q', '--allow-empty', '-m', 'release 2.33.0');
    git(peer, 'tag', 'v2.33.0');
    git(peer, 'push', '-q', 'origin', 'main', 'v2.33.0');

    const after = await snapshotOriginState(local);
    expect(after).not.toBeNull();
    const drift = detectOriginDrift(before as OriginSnapshot, after as OriginSnapshot);
    expect(drift?.kind).toBe('new-tag');
    expect(drift?.newTags).toEqual(['v2.33.0']);
  });

  it('startOriginDriftWatch stops a release org mid-run with a clear message on origin drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-watch-'));
    temps.push(dir);
    const bus = new OrgBus('release', 'run-watch', dir);
    const events: Array<{ reason?: string; msg?: string }> = [];
    bus.subscribe((e) => events.push({ reason: e.reason, msg: e.msg }));

    const def = OrgDefSchema.parse({
      name: 'release',
      goal: 'release',
      roles: [{ id: 'release-captain', title: 'Captain', type: 'boss', reports_to: null }],
    });
    const stopOrg = vi.fn().mockResolvedValue(undefined);
    const daemon = { root: dir, stopOrg } as unknown as OrgDaemon;
    const running = {
      def,
      run: 'run-watch',
      bus,
      agents: new Map(),
      roleSlots: new Map(),
      bossRoleId: 'release-captain',
      glossary: [],
      respawning: new Set(),
      busEvents: () => [],
      taskDag: new TaskDag(),
    } as unknown as RunningOrg;

    let call = 0;
    const snapshots: OriginSnapshot[] = [
      { mainSha: '1111111111111111111111111111111111111111', versionTags: new Set(['v2.32.0']) },
      { mainSha: '1111111111111111111111111111111111111111', versionTags: new Set(['v2.32.0', 'v2.33.0']) },
    ];
    const stop = startOriginDriftWatch(daemon, 'release', running, {
      intervalMs: 20,
      probe: () => snapshots[Math.min(call++, snapshots.length - 1)],
    });
    expect(stop).toBeTypeOf('function');

    await new Promise((r) => setTimeout(r, 80));
    stop?.();

    expect(stopOrg).toHaveBeenCalledWith('release', { closedBy: 'origin-drift' });
    expect(events.some((e) => e.reason === 'origin-drift' && e.msg?.includes('v2.33.0'))).toBe(true);
    await bus.seal();
  });
});
