// packages/@monomind/cli/__tests__/orgrt/exec-mask-refusal-daemon.test.ts
/**
 * A role this host's mask refuses (policy.sandbox.denyExec under the macOS
 * Seatbelt or native Windows mask, or without a bubblewrap that starts; and
 * policy.sandbox.mode 'required' without the SDK sandbox) is refused once: the
 * next attempt would be refused the same way, so neither the role nor, when it
 * is the boss, the whole org is restarted. Each host is simulated on any host,
 * through a real OrgDaemon with a scripted queryFn (no model).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrgDaemon } from '../../src/orgrt/daemon.js';

/** The host the mocked layers below see. */
const host = vi.hoisted(() => ({ platform: 'darwin' as NodeJS.Platform }));

vi.mock('../../src/orgrt/exec-deny.js', async (orig) => {
  const real = await orig<typeof import('../../src/orgrt/exec-deny.js')>();
  return {
    ...real,
    roleExecMask: (args: Parameters<typeof real.roleExecMask>[0]) =>
      real.roleExecMask({
        ...args,
        authorityMask: undefined,
        platform: host.platform,
        availability: { available: false, reason: 'bwrap not found (ENOENT)' },
      }),
  };
});
vi.mock('../../src/orgrt/role-sandbox.js', async (orig) => {
  const real = await orig<typeof import('../../src/orgrt/role-sandbox.js')>();
  return {
    ...real,
    resolveRoleGitEnforcement: (args: Parameters<typeof real.resolveRoleGitEnforcement>[0]) =>
      real.resolveRoleGitEnforcement({
        ...args,
        availability: { available: false, reason: 'bwrap and socat not found on PATH' },
      }),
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

/** An org whose role `denied` has sandbox settings the host cannot meet. */
function org(denied: 'boss' | 'coder', sandbox: Record<string, unknown>): void {
  const policy = (id: string) => (id === denied ? { policy: { sandbox } } : {});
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

const denyExec = { denyExec: ['git'] };
describe.each([
  ['the Seatbelt mask', 'darwin', denyExec, 'deny-exec-unavailable'],
  ['the native Windows mask', 'win32', denyExec, 'deny-exec-unavailable'],
  ['a host without bubblewrap', 'linux', denyExec, 'deny-exec-unavailable'],
  [
    "sandbox mode 'required' without the SDK sandbox",
    'linux',
    { mode: 'required' },
    'git-sandbox-required',
  ],
] as const)('a role refused by %s', (_name, platform, sandbox, refusal) => {
  beforeEach(() => {
    host.platform = platform;
  });

  it('is not restarted, and the org goes on', async () => {
    org('coder', sandbox);
    const running = await daemon.startOrg('alpha');
    await daemon.deliver('alpha', 'boss', 'coder', 'task', 'hello');
    const of = (reason: string) =>
      running.busEvents().filter((e) => e.reason === reason && e.from === 'coder');
    await vi.waitFor(() => expect(of('agent-session-crash')).toHaveLength(1), { timeout: 10_000 });
    expect(of(refusal)).toHaveLength(1);
    expect(of('agent-fatal')).toHaveLength(1);
    expect(of('agent-restart')).toHaveLength(0);
    expect(daemon.getOrg('alpha')).toBe(running);
  }, 30_000);

  it('as the boss, ends the run without restarting the org', async () => {
    org('boss', sandbox);
    const start = vi.spyOn(daemon, 'startOrg');
    const stop = vi.spyOn(daemon, 'stopOrg');
    const running = await daemon.startOrg('alpha');
    await vi.waitFor(() => expect(daemon.getOrg('alpha')).toBeUndefined(), { timeout: 10_000 });
    expect(stop).toHaveBeenCalledWith('alpha', { closedBy: 'boss-refused' });
    expect(start).toHaveBeenCalledTimes(1);
    const reasons = running.busEvents().map((e) => e.reason);
    expect(reasons.filter((r) => r === refusal)).toHaveLength(1);
    expect(reasons).not.toContain('agent-restart');
    expect(reasons).not.toContain('boss-restart');
  }, 30_000);
});
