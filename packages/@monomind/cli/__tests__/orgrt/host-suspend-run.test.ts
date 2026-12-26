/**
 * The host sleeps during a run: on wake the gap must not be taken for a stall,
 * and a role that stays silent afterwards is still caught after its normal
 * limit. Fake clock: `sleep()` moves Date without running any timer.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { OrgDaemon, type RunningOrg } from '../../src/orgrt/daemon.js';
import { dagCreateTask } from '../../src/orgrt/decisions.js';
import { hostSleep } from '../../src/orgrt/host-suspend.js';
import { keepAwake } from '../../src/orgrt/keep-awake.js';

const okQuery = ({ prompt }: any) =>
  (async function* () {
    for await (const _m of prompt) {
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
      yield { type: 'result', subtype: 'success', session_id: 's', usage: {}, total_cost_usd: 0 };
    }
  })();

const events = (running: RunningOrg, reason: string) =>
  running.busEvents().filter((e) => e.reason === reason);

const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms);

let daemon: OrgDaemon | undefined;
let root: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] });
  root = mkdtempSync(join(tmpdir(), 'host-suspend-run-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await daemon?.stopAll();
  daemon = undefined;
});

async function start(runConfig: Record<string, unknown>): Promise<RunningOrg> {
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/o.json'),
    JSON.stringify({
      name: 'o',
      goal: 'g',
      run_config: runConfig,
      roles: [
        { id: 'boss', title: 'boss', type: 'boss', reports_to: null },
        { id: 'worker', title: 'worker', type: 'worker', reports_to: 'boss' },
      ],
    }),
  );
  daemon = new OrgDaemon(root, { queryFn: okQuery as any, forward: false, stopWaitMs: 200 });
  const running = await daemon.startOrg('o');
  while (!running.busEvents().some((e) => e.type === 'usage' && e.from === 'boss'))
    await new Promise((r) => setTimeout(r, 10)); // setTimeout is real here
  return running;
}

describe('host suspension during an org run', () => {
  it('holds the computer awake from the run start to its stop', async () => {
    const release = vi.fn();
    const hold = vi.spyOn(keepAwake, 'hold').mockReturnValue(release);
    await start({ idle_minutes: 0 });
    expect(hold).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    await daemon!.stopAll();
    expect(release).toHaveBeenCalledTimes(1);
    hold.mockRestore();
  });

  it('idle watchdog: no nudge on wake, one host-suspended event, a real stall still nudges', async () => {
    const running = await start({ idle_minutes: 10 });
    await vi.advanceTimersByTimeAsync(60_000);
    sleep(16 * 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events(running, 'idle-nudge')).toHaveLength(0);
    const suspended = events(running, 'host-suspended');
    expect(suspended).toHaveLength(1);
    expect((suspended[0].data as any).seconds).toBeGreaterThan(900);
    // 2 awake minutes so far: the nudge is due after 10.
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(events(running, 'idle-nudge')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(events(running, 'idle-nudge')).toHaveLength(1);
  });

  it('idle watchdog: repeated short dark wakes add up', async () => {
    const running = await start({ idle_minutes: 10 });
    for (let i = 0; i < 5; i++) {
      sleep(5 * 60_000);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(events(running, 'host-suspended')).toHaveLength(5);
    expect(events(running, 'idle-nudge')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(events(running, 'idle-nudge')).toHaveLength(1);
  });

  it('idle watchdog: a tick only a little late is not suspension', async () => {
    const running = await start({ idle_minutes: 10 });
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    sleep(50_000); // a blocked event loop or a slow machine
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events(running, 'host-suspended')).toHaveLength(0);
    expect(events(running, 'idle-nudge')).toHaveLength(1);
  });

  /** The wall clock is set (NTP, by hand): no time passed. */
  const step = sleep;

  it('a small step back right after a wake keeps the sleep', async () => {
    const running = await start({ idle_minutes: 10 });
    await vi.advanceTimersByTimeAsync(60_000);
    sleep(20 * 60_000);
    hostSleep.check(); // the wake is seen, then NTP corrects the clock
    step(-100);
    hostSleep.check(); // and a watchdog runs before the next heartbeat
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events(running, 'idle-nudge')).toHaveLength(0);
    expect(events(running, 'host-suspended')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(events(running, 'idle-nudge')).toHaveLength(1);
  });

  it('a large step back without a sleep does not hide a stall', async () => {
    const running = await start({ idle_minutes: 10 });
    await vi.advanceTimersByTimeAsync(60_000);
    step(-20 * 60_000);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(events(running, 'idle-nudge')).toHaveLength(1);
    expect(events(running, 'host-suspended')).toHaveLength(0);
  });

  it('a step forward is not silence', async () => {
    const running = await start({ idle_minutes: 10 });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    step(20 * 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events(running, 'idle-nudge')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(events(running, 'idle-nudge')).toHaveLength(1);
  });

  it('several sleeps and steps in a row: the nudge is due after 10 awake minutes', async () => {
    const running = await start({ idle_minutes: 10 });
    for (const move of [16 * 60_000, -100, -20 * 60_000, 30_000, 45 * 60_000, -3_000]) {
      await vi.advanceTimersByTimeAsync(60_000);
      step(move);
    }
    await vi.advanceTimersByTimeAsync(2 * 60_000); // 8 awake minutes
    expect(events(running, 'idle-nudge')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(events(running, 'idle-nudge')).toHaveLength(1);
  });

  it('lead watch: a role is not reported silent for the time the host slept', async () => {
    const running = await start({ idle_minutes: 0, lead_watch: { silent_s: 180 } });
    dagCreateTask(daemon!, 'o', 'boss', 'do it', 'worker', []);
    while (!running.busEvents().some((e) => e.type === 'usage' && e.from === 'worker'))
      await new Promise((r) => setTimeout(r, 10));
    await vi.advanceTimersByTimeAsync(20_000);
    sleep(16 * 60_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(events(running, 'lead-watch')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(events(running, 'lead-watch')).toHaveLength(1);
  });
});
