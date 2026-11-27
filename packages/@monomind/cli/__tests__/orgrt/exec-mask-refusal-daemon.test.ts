// packages/@monomind/cli/__tests__/orgrt/exec-mask-refusal-daemon.test.ts
/**
 * A role the macOS Seatbelt mask refuses (policy.sandbox.denyExec) is refused
 * once: the same mask would refuse it again, so neither the role nor, when it
 * is the boss, the whole org is restarted. The mask is built for darwin on any
 * host, through a real OrgDaemon with a scripted queryFn (no model).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrgDaemon } from '../../src/orgrt/daemon.js';

vi.mock('../../src/orgrt/exec-deny.js', async (orig) => {
  const real = await orig<typeof import('../../src/orgrt/exec-deny.js')>();
  return {
    ...real,
    roleExecMask: (args: Parameters<typeof real.roleExecMask>[0]) =>
      real.roleExecMask({ ...args, authorityMask: undefined, platform: 'darwin' }),
  };
});

let root: string;
let daemon: OrgDaemon;
beforeEach(() => {
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'exec-mask-refusal-'));
  const queryFn = ({ prompt }: { prompt: AsyncIterable<unknown> }) =>
    (async function* () {
      for await (const _m of prompt)
        yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } };
    })();
  daemon = new OrgDaemon(root, {
    queryFn: queryFn as never,
    forward: false,
    stopWaitMs: 50,
    crashBackoffsMs: [10, 10, 10],
    bossRestartBackoffMs: [10, 10],
  });
});
afterEach(async () => {
  await daemon.stopAll().catch(() => {});
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** An org whose role `denied` asks for what the Seatbelt mask cannot do. */
function org(denied: 'boss' | 'coder'): void {
  const policy = (id: string) =>
    id === denied ? { policy: { sandbox: { denyExec: ['git'] } } } : {};
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/alpha.json'),
    JSON.stringify({
      name: 'alpha',
      goal: 'goal of alpha',
      roles: [
        { id: 'boss', title: 'Boss', type: 'boss', reports_to: null, ...policy('boss') },
        { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', ...policy('coder') },
      ],
    }),
  );
}

describe('a role the Seatbelt mask refuses', () => {
  it('is not restarted, and the org goes on', async () => {
    org('coder');
    const running = await daemon.startOrg('alpha');
    await daemon.deliver('alpha', 'boss', 'coder', 'task', 'hello');
    const of = (reason: string) =>
      running.busEvents().filter((e) => e.reason === reason && e.from === 'coder');
    await vi.waitFor(() => expect(of('agent-session-crash')).toHaveLength(1), { timeout: 10_000 });
    expect(of('deny-exec-unavailable')).toHaveLength(1);
    expect(of('agent-fatal')).toHaveLength(1);
    expect(of('agent-restart')).toHaveLength(0);
    expect(daemon.getOrg('alpha')).toBe(running);
  }, 30_000);

  it('as the boss, ends the run without restarting the org', async () => {
    org('boss');
    const start = vi.spyOn(daemon, 'startOrg');
    const stop = vi.spyOn(daemon, 'stopOrg');
    const running = await daemon.startOrg('alpha');
    await vi.waitFor(() => expect(daemon.getOrg('alpha')).toBeUndefined(), { timeout: 10_000 });
    expect(stop).toHaveBeenCalledWith('alpha', { closedBy: 'boss-refused' });
    expect(start).toHaveBeenCalledTimes(1);
    const reasons = running.busEvents().map((e) => e.reason);
    expect(reasons.filter((r) => r === 'deny-exec-unavailable')).toHaveLength(1);
    expect(reasons).not.toContain('agent-restart');
    expect(reasons).not.toContain('boss-restart');
  }, 30_000);
});
