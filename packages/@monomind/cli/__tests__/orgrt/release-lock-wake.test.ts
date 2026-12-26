/**
 * After a sleep every heartbeat looks old. A contender is another process and
 * cannot know the computer slept, so a quiet log alone must not break a live
 * owner's lock: it watches for a new heartbeat during a grace it spends awake.
 * The daemon side runs on fake timers; release-lock.mjs gets a fake clock
 * preloaded (its waits advance the clock and return at once).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { OrgDaemon } from '../../src/orgrt/daemon.js';
import type { RunningOrg } from '../../src/orgrt/daemon-types.js';
import {
  acquireReleaseLock,
  releaseHeldReleaseLock,
} from '../../src/orgrt/release-guard.js';
import { claimReleaseLock, startReleaseLockBeat } from '../../src/orgrt/release-lock-watch.js';

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../scripts/release-lock.mjs',
);
const children: Array<() => void> = [];
const repos: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (children.length) children.pop()?.();
  while (repos.length) releaseHeldReleaseLock(repos.pop() as string, 'release');
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'release-wake-'));
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  repos.push(repo);
  const lockRoot = join(dir, 'locks');
  const bus = join(repo, '.monomind/orgs/release/run-A/bus.jsonl');
  return { dir, repo, lockRoot, bus, runDir: dirname(bus) };
}

/** Sets a file's mtime back, as a sleep leaves a heartbeat. */
const quiet = (file: string, minutes = 35): void => {
  const at = new Date(Date.now() - minutes * 60_000);
  utimesSync(file, at, at);
};
const info = (lockDir: string) => JSON.parse(readFileSync(join(lockDir, 'info.json'), 'utf8'));
const edit = (lockDir: string, patch: Record<string, unknown>) =>
  writeFileSync(join(lockDir, 'info.json'), JSON.stringify({ ...info(lockDir), ...patch }));

function liveProcess() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  children.push(() => child.kill('SIGKILL'));
  return child;
}

/** Run A holds the lock, its owner alive, its log quiet for 35 minutes. */
function held() {
  const t = setup();
  const owner = liveProcess();
  const got = acquireReleaseLock(t.repo, 'release', 'run-A', {
    lockRoot: t.lockRoot,
    pid: owner.pid,
  });
  quiet(t.bus);
  return { ...t, owner, lockDir: got.lockDir as string };
}

const contend = (t: { repo: string; lockRoot: string }) =>
  claimReleaseLock(t.repo, 'release', 'run-B', { lockRoot: t.lockRoot });

describe('release lock after a sleep (daemon)', () => {
  it('a quiet log alone does not break the lock of a live owner', () => {
    const t = held();
    const got = acquireReleaseLock(t.repo, 'release', 'run-B', { lockRoot: t.lockRoot });
    expect(got.ok).toBe(false);
    expect(info(t.lockDir).run).toBe('run-A');
  });

  it('an owner that beats during the grace keeps the lock', async () => {
    const t = held();
    vi.useFakeTimers();
    const claim = contend(t);
    await vi.advanceTimersByTimeAsync(5_000);
    const now = new Date();
    utimesSync(t.bus, now, now);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await claim).ok).toBe(false);
    expect(info(t.lockDir).run).toBe('run-A');
  });

  it('no heartbeat during the whole grace, spent awake: the lock is taken over', async () => {
    const t = held();
    vi.useFakeTimers();
    let done = false;
    const claim = contend(t).finally(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(20_500);
    vi.setSystemTime(Date.now() + 3_600_000); // the contender slept: the grace starts over
    await vi.advanceTimersByTimeAsync(20_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await claim).ok).toBe(true);
    expect(info(t.lockDir).run).toBe('run-B');
  });

  /** Claims while the owner does `meanwhile` five seconds into the watch. */
  async function claimWhile(meanwhile: (t: ReturnType<typeof held>) => void) {
    const t = held();
    vi.useFakeTimers();
    const claim = contend(t);
    await vi.advanceTimersByTimeAsync(5_000);
    meanwhile(t);
    await vi.advanceTimersByTimeAsync(5_000);
    return { t, got: await claim };
  }

  it('a lock released during the watch is taken', async () => {
    const { t, got } = await claimWhile((h) => renameSync(h.lockDir, `${h.lockDir}.gone`));
    expect(got.ok).toBe(true);
    expect(info(t.lockDir).run).toBe('run-B');
  });

  it('a run that ends during the watch gives up its lock', async () => {
    const { got } = await claimWhile((h) =>
      appendFileSync(h.bus, `{"reason":"org-stopped","ts":${Date.now() + 1}}\n`),
    );
    expect(got.ok).toBe(true);
  });

  it('a dead owner, or a pid now held by another process, is replaced at once', async () => {
    const dead = held();
    dead.owner.kill('SIGKILL');
    await new Promise((r) => dead.owner.once('exit', r));
    expect(
      acquireReleaseLock(dead.repo, 'release', 'run-B', { lockRoot: dead.lockRoot }).ok,
    ).toBe(true);

    const reused = held();
    const start = info(reused.lockDir).pidStart as string;
    expect(start).toBeTruthy();
    edit(reused.lockDir, { pidStart: `${start}0` });
    expect(
      acquireReleaseLock(reused.repo, 'release', 'run-B', { lockRoot: reused.lockRoot }).ok,
    ).toBe(true);
  });
});

/** A lock as 2.36.0 wrote it (no start identity) whose pid is another user's now. */
const takenByAnotherUser = (): ReturnType<typeof held> => {
  const t = held();
  edit(t.lockDir, { pid: 1, pidStart: undefined });
  return t;
};
const asRoot = process.getuid?.() === 0;

describe('release lock holder that is not proven', () => {
  // reason: root may signal every process, so no EPERM to test
  it.skipIf(asRoot)('another user’s process is not the holder: taken at once', () => {
    const t = takenByAnotherUser();
    const got = acquireReleaseLock(t.repo, 'release', 'run-B', { lockRoot: t.lockRoot });
    expect(got.ok).toBe(true);
  });

  it('a missing run log is watched for the grace, then the lock is taken', async () => {
    const t = held();
    rmSync(t.bus);
    vi.useFakeTimers();
    const claim = contend(t);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await claim).ok).toBe(true);
    expect(info(t.lockDir).run).toBe('run-B');
  });

  it('a missing run log does not break the lock of an owner that beats', async () => {
    const t = held();
    rmSync(t.bus);
    vi.useFakeTimers();
    const claim = contend(t);
    await vi.advanceTimersByTimeAsync(5_000);
    utimesSync(t.lockDir, new Date(), new Date());
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await claim).ok).toBe(false);
    expect(info(t.lockDir).run).toBe('run-A');
  });
});

describe('release lock owner', () => {
  function owner() {
    const t = setup();
    vi.useFakeTimers();
    const got = acquireReleaseLock(t.repo, 'release', 'run-A', { lockRoot: t.lockRoot });
    const stopOrg = vi.fn(async () => {});
    const emit = vi.fn();
    const running = { run: 'run-A', bus: { emit } } as unknown as RunningOrg;
    const daemon = { root: t.repo, orgs: new Map([['release', running]]), stopOrg };
    const stop = startReleaseLockBeat(daemon as unknown as OrgDaemon, 'release', running);
    children.push(() => stop?.());
    return { ...t, lockDir: got.lockDir as string, stopOrg, emit };
  }

  it('beats while it holds the lock', async () => {
    const t = owner();
    quiet(t.lockDir);
    const before = statSync(t.lockDir).mtimeMs;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(statSync(t.lockDir).mtimeMs).toBeGreaterThan(before + 60_000);
    expect(t.stopOrg).not.toHaveBeenCalled();
  });

  it('stops its run once another run holds its lock', async () => {
    const t = owner();
    edit(t.lockDir, { run: 'run-B' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.stopOrg).toHaveBeenCalledTimes(1);
    expect(t.stopOrg).toHaveBeenCalledWith('release', { closedBy: 'release-lock-lost' });
    expect(t.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'audit', reason: 'release-lock-lost' }),
    );
  });

  const release = (t: ReturnType<typeof owner>, ...args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, 'release', ...args, '--lock-root', t.lockRoot], {
      cwd: t.repo,
      env: { ...process.env, MONOMIND_ORG_RUN: '' },
    });

  it.each([
    ['someone else', ['--force']],
    ['the holder’s own run id', ['--force', '--run', 'run-A']],
  ])('stops at its next beat after release --force by %s', async (_who, args) => {
    const t = owner();
    release(t, ...args);
    expect(existsSync(t.lockDir)).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.stopOrg).toHaveBeenCalledWith('release', { closedBy: 'release-lock-lost' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.stopOrg).toHaveBeenCalledTimes(1);
  });

  it('is not stopped by a release that could not leave its marker', async () => {
    const t = owner();
    // What a role that cannot write the run directory leaves: no lock, no mark.
    renameSync(t.lockDir, `${t.lockDir}.released`);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.stopOrg).not.toHaveBeenCalled();
  });

  it('is not stopped by a force mark left from before it took the lock again', async () => {
    const t = owner();
    release(t, '--force');
    releaseHeldReleaseLock(t.repo, 'release');
    acquireReleaseLock(t.repo, 'release', 'run-A', { lockRoot: t.lockRoot });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.stopOrg).not.toHaveBeenCalled();
  });

  it('is not stopped when its own daemon drops the lock', async () => {
    const t = owner();
    releaseHeldReleaseLock(t.repo, 'release');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.stopOrg).not.toHaveBeenCalled();
  });

  it('is not stopped by a later run after it released the lock itself', async () => {
    const t = owner();
    spawnSync(
      process.execPath,
      [SCRIPT, 'release', '--run', 'run-A', '--lock-root', t.lockRoot],
      { cwd: t.repo },
    );
    expect(existsSync(t.lockDir)).toBe(false);
    acquireReleaseLock(t.repo, 'other', 'run-C', { lockRoot: t.lockRoot });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.stopOrg).not.toHaveBeenCalled();
  });
});

const FAKE_CLOCK = `
import { renameSync, utimesSync } from 'node:fs';
let offset = 0;
let waits = 0;
const real = Date.now.bind(Date);
Date.now = () => real() + offset;
Atomics.wait = (_a, _i, _v, ms) => {
  offset += ms;
  waits++;
  if (waits === Number(process.env.SLEEP_AT)) offset += 3_600_000;
  if (waits === Number(process.env.BEAT_AT)) utimesSync(process.env.BEAT_FILE, new Date(), new Date());
  if (waits === Number(process.env.FREE_AT)) renameSync(process.env.FREE_DIR, process.env.FREE_DIR + '.gone');
  return 'timed-out';
};
process.on('exit', () => process.stderr.write('waits=' + waits + '\\n'));
`;

describe('release-lock.mjs after a sleep', () => {
  function script(t: ReturnType<typeof held>, args: string[], env: Record<string, string> = {}) {
    const preload = join(t.dir, 'fake-clock.mjs');
    writeFileSync(preload, FAKE_CLOCK);
    const r = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(preload).href, SCRIPT, ...args, '--lock-root', t.lockRoot],
      { cwd: t.repo, encoding: 'utf8', env: { ...process.env, MONOMIND_ORG_RUN: '', ...env } },
    );
    return { status: r.status, out: r.stdout, waits: Number(/waits=(\d+)/.exec(r.stderr)?.[1]) };
  }
  const acquire = ['acquire', '--run', 'run-B', '--pid', String(process.pid)];

  it('reports a quiet lock of a live owner as held on status', () => {
    const r = script(held(), ['status']);
    expect(r.status).toBe(3);
    expect(r.out).toMatch(/held by run run-A/);
  });

  it('an owner that beats during the grace keeps the lock', () => {
    const t = held();
    const r = script(t, acquire, { BEAT_AT: '5', BEAT_FILE: t.bus });
    expect(r.status).toBe(3);
    expect(info(t.lockDir).run).toBe('run-A');
  });

  // reason: root may signal every process, so no EPERM to test
  it.skipIf(asRoot)('does not take another user’s process for the holder', () => {
    const r = script(takenByAnotherUser(), ['status']);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/stale: run run-A/);
  });

  it('takes a lock released during the watch', () => {
    const t = held();
    const r = script(t, acquire, { FREE_AT: '5', FREE_DIR: t.lockDir });
    expect(r.status).toBe(0);
    expect(info(t.lockDir).run).toBe('run-B');
  });

  it('takes over after a whole grace awake without a heartbeat', () => {
    const t = held();
    const r = script(t, acquire, { SLEEP_AT: '20' });
    expect(r.status).toBe(0);
    expect(r.waits).toBeGreaterThanOrEqual(45);
    expect(info(t.lockDir).run).toBe('run-B');
  });
});
