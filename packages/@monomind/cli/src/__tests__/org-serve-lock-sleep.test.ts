/**
 * The `org serve` lock across a host sleep. Every heartbeat looks stale after a
 * wake, so an old stamp alone must not let a second daemon take over a live one,
 * and a daemon that did lose the lock has to stop.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type RunFn = (name: string, intervalMs: number) => Promise<void>;
const serve = vi.hoisted(() => ({
  runFn: undefined as undefined | RunFn,
  runScheduled: vi.fn(async () => {}),
  finish: vi.fn(),
}));

vi.mock('../orgrt/scheduler.js', () => ({
  parseSchedule: () => null,
  OrgScheduler: class {
    constructor(runFn: RunFn) {
      serve.runFn = runFn;
    }
    add() {}
    stop() {}
  },
}));
vi.mock('../orgrt/scheduled-run.js', async (orig) => ({
  ...(await orig<typeof import('../orgrt/scheduled-run.js')>()),
  runScheduledIteration: serve.runScheduled,
}));
// The real one ends the process.
vi.mock('../orgrt/serve-shutdown.js', () => ({
  installServeShutdown: () => ({ finish: serve.finish }),
}));
vi.mock('../memory/memory-bridge.js', () => ({ disableLocalModels: () => {} }));

import { checkServeLock, claimServeLock, liveServeDaemonPid } from '../commands/org-control.js';
import { serveAction } from '../commands/org-serve.js';
import { OrgDaemon } from '../orgrt/daemon.js';
import { processStartId } from '../orgrt/run-liveness.js';

/** A live process that is not this one. */
const OTHER = process.ppid;

let cwd: string;
const heartbeatPath = (): string => join(cwd, '.monomind', 'serve-heartbeat.json');
const beat = (pid: number, ageMs = 0, extra: Record<string, unknown> = {}): void => {
  mkdirSync(join(cwd, '.monomind'), { recursive: true });
  const updatedAt = new Date(Date.now() - ageMs).toISOString();
  writeFileSync(heartbeatPath(), JSON.stringify({ pid, updatedAt, ...extra }), 'utf8');
};
const holder = (): number => JSON.parse(readFileSync(heartbeatPath(), 'utf8')).pid;
/** The heartbeat an owner leaves after the computer slept for an hour. */
const asleepAnHour = (): void => beat(OTHER, 3_600_000);

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'serve-lock-sleep-'));
  serve.runFn = undefined;
  serve.runScheduled.mockClear();
  serve.finish.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('claiming the serve lock from a quiet daemon', () => {
  /** Starts a claim and reports its result once there is one. */
  const claim = () => {
    const seen: { result?: Awaited<ReturnType<typeof claimServeLock>> } = {};
    void claimServeLock(cwd).then((result) => {
      seen.result = result;
    });
    return seen;
  };

  it('does not take a live owner whose stamp is only old', () => {
    asleepAnHour();
    expect(checkServeLock(cwd)).toMatchObject({ ok: false, pid: OTHER });
    expect(holder()).toBe(OTHER);
  });

  it('is refused when the owner beats during the grace', async () => {
    vi.useFakeTimers();
    asleepAnHour();
    const seen = claim();
    await vi.advanceTimersByTimeAsync(30_000);
    beat(OTHER);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.result).toMatchObject({ ok: false, pid: OTHER });
    expect(holder()).toBe(OTHER);
  });

  it('takes over only after more than two beats without one', async () => {
    vi.useFakeTimers();
    asleepAnHour();
    const seen = claim();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(seen.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(seen.result).toEqual({ ok: true, staleHeartbeatRemoved: true });
  });

  it('starts the grace over when the watcher itself slept', async () => {
    vi.useFakeTimers();
    asleepAnHour();
    const seen = claim();
    await vi.advanceTimersByTimeAsync(60_000);
    vi.setSystemTime(Date.now() + 3_600_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(seen.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.result).toMatchObject({ ok: true });
  });

  it('takes a dead owner, or a reused pid, at once', async () => {
    beat(999_999_999);
    expect(await claimServeLock(cwd)).toEqual({ ok: true, staleHeartbeatRemoved: true });
    // Same way of reading the identity as now, another process's start time.
    const own = processStartId(OTHER) ?? '';
    beat(OTHER, 0, { pidStart: `${own.slice(0, own.indexOf(':'))}:not-its-start` });
    expect(await claimServeLock(cwd)).toEqual({ ok: true, staleHeartbeatRemoved: true });
  });

  it('a lookup reports a quiet owner as live when its identity is verified', () => {
    beat(OTHER, 3_600_000, { pidStart: processStartId(OTHER) });
    expect(liveServeDaemonPid(cwd)).toBe(OTHER);
    // Without one, the pid may since belong to anything.
    asleepAnHour();
    expect(liveServeDaemonPid(cwd)).toBeNull();
  });
});

describe('a daemon that lost the serve lock', () => {
  it('neither overwrites nor removes the new owner’s heartbeat', () => {
    const daemon = new OrgDaemon(cwd, { crossProcess: false });
    beat(OTHER);
    expect(daemon.writeHeartbeat()).toBe(OTHER);
    daemon.clearHeartbeat();
    expect(holder()).toBe(OTHER);
  });

  const startServe = async () => {
    const done = serveAction({ cwd, flags: { crossProcess: false }, args: [] } as never);
    await vi.waitFor(() => expect(serve.runFn).toBeDefined());
    return { done };
  };

  it('stops at its next beat', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { done } = await startServe();
    beat(OTHER);
    await vi.advanceTimersByTimeAsync(30_000);
    await done;
    expect(serve.finish).toHaveBeenCalled();
    expect(holder()).toBe(OTHER);
  });

  it('starts no scheduled run before that beat', async () => {
    const { done } = await startServe();
    beat(OTHER);
    await serve.runFn?.('alpha', 60_000);
    await done;
    expect(serve.runScheduled).not.toHaveBeenCalled();
  });
});
