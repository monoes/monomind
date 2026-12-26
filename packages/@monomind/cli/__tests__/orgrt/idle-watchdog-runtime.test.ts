/**
 * The idle watchdog as it runs inside a started org, on fake intervals and a
 * fake clock (setTimeout stays real, so sessions still run).
 *  - `org reload` reported run_config.idle_minutes as changed while the
 *    watchdog kept the value it started with; 0 -> n never started one.
 *  - a throw inside a tick escaped the interval as an uncaughtException,
 *    which `org run` / serve turn into exiting the process (every org).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrgDaemon, type RunningOrg } from '../../src/orgrt/daemon.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

function writeOrg(root: string, idleMinutes: number): void {
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/o.json'),
    JSON.stringify({
      name: 'o',
      goal: 'g',
      run_config: { idle_minutes: idleMinutes },
      roles: [{ id: 'boss', title: 'boss', type: 'boss', reports_to: null }],
    }),
  );
}

const okQuery = ({ prompt }: any) =>
  (async function* () {
    for await (const _m of prompt) {
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
      yield { type: 'result', subtype: 'success', session_id: 's', usage: {}, total_cost_usd: 0 };
    }
  })();

const events = (running: RunningOrg, reason: string) =>
  running.busEvents().filter((e) => e.reason === reason);

let daemon: OrgDaemon | undefined;
let root: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] });
  root = mkdtempSync(join(tmpdir(), 'idle-watchdog-runtime-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await daemon?.stopAll();
  daemon = undefined;
});

async function start(idleMinutes: number): Promise<RunningOrg> {
  writeOrg(root, idleMinutes);
  daemon = new OrgDaemon(root, { queryFn: okQuery as any, forward: false, stopWaitMs: 200 });
  const running = await daemon.startOrg('o');
  // Wait for the boss's first turn to end (usage is its last event). Events that
  // arrive after the fake clock has moved count as later activity and push the
  // nudge out, so a fixed sleep made these tests flaky.
  while (!running.busEvents().some((e) => e.type === 'usage' && e.from === 'boss'))
    await new Promise((r) => setTimeout(r, 10)); // setTimeout is real here
  return running;
}

describe('org reload — run_config.idle_minutes reaches the idle watchdog', () => {
  it('10 -> 1: the nudge fires after about a minute', async () => {
    const running = await start(10);
    writeOrg(root, 1);
    expect(daemon!.reloadOrgDef('o').changed).toContain('run_config.idle_minutes');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(events(running, 'idle-nudge')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(events(running, 'idle-nudge')).toHaveLength(1);
  });

  it('0 -> 1: starts a watchdog', async () => {
    const running = await start(0);
    expect(daemon!.watchdogs.has('o')).toBe(false);
    writeOrg(root, 1);
    daemon!.reloadOrgDef('o');
    expect(daemon!.watchdogs.has('o')).toBe(true);
    await vi.advanceTimersByTimeAsync(95_000);
    expect(events(running, 'idle-nudge')).toHaveLength(1);
  });

  it('1 -> 0: stops it', async () => {
    const running = await start(1);
    writeOrg(root, 0);
    daemon!.reloadOrgDef('o');
    expect(daemon!.watchdogs.has('o')).toBe(false);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(events(running, 'idle-nudge')).toHaveLength(0);
  });
});

describe('idle watchdog tick errors', () => {
  it('a throwing tick step is caught and audited, not thrown out of the interval', async () => {
    const running = await start(1);
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    try {
      running.taskDag!.unblockExpired = () => {
        throw new Error('dag broke');
      };
      await vi.advanceTimersByTimeAsync(30_000);
      expect(uncaught).not.toHaveBeenCalled();
      const errs = events(running, 'watchdog-error');
      expect(errs).toHaveLength(1);
      expect(errs[0].msg).toMatch(/dag broke/);
    } finally {
      process.off('uncaughtException', uncaught);
    }
  });
});
