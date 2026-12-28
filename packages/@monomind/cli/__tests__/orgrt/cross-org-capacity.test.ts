// packages/@monomind/cli/__tests__/orgrt/cross-org-capacity.test.ts
// Verifies cross-org-deliver removes the inline capacity wait:
// - stopOrg during resource deferral spawns nothing
// - two messages while deferred both arrive once capacity recovers
// - no dispatch-assignee-unresolved audit during deferral
// - queueMessage failure restores pendingRoles

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

const rgState = vi.hoisted(() => ({
  checkOk: false,
  waitResolvers: [] as Array<(v: { ok: boolean; reason?: string }) => void>,
  queueShouldFail: false,
}));

vi.mock('../../src/shared/resource-governor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/resource-governor.js')>();
  return {
    ...actual,
    checkResources: () =>
      rgState.checkOk ? { ok: true } : { ok: false, reason: 'low memory (simulated)' },
    waitForCapacity: () =>
      new Promise<{ ok: boolean; reason?: string }>((resolve) => {
        rgState.waitResolvers.push(resolve);
      }),
  };
});

vi.mock('../../src/orgrt/inbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/orgrt/inbox.js')>();
  return {
    ...actual,
    queueMessage: (...args: Parameters<typeof actual.queueMessage>) => {
      if (rgState.queueShouldFail) return false;
      return actual.queueMessage(...args);
    },
  };
});

import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { dagCreateTask } from '../../src/orgrt/decisions.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

let root: string;
let activeDaemon: OrgDaemon | undefined;

function writeDef(dir: string) {
  mkdirSync(join(dir, '.monomind', 'orgs'), { recursive: true });
  const def = OrgDefSchema.parse({
    name: 'caporg',
    goal: 'test capacity deferral',
    roles: [
      { id: 'boss', type: 'boss' },
      { id: 'worker', type: 'worker', reports_to: 'boss' },
    ],
    run_config: { idle_minutes: 0 },
  });
  writeFileSync(join(dir, '.monomind', 'orgs', 'caporg.json'), JSON.stringify(def));
}

function makeQuery(seen: Map<string, string[]>) {
  return (async function* ({ prompt, options }: any) {
    const role = /agent "([^"]+)"/.exec(options?.systemPrompt ?? '')?.[1] ?? 'unknown';
    if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
      for await (const msg of prompt) {
        const text = typeof msg === 'string' ? msg : (msg?.message?.content ?? JSON.stringify(msg));
        seen.set(role, [...(seen.get(role) ?? []), text]);
        yield { type: 'result', session_id: `s-${role}`, subtype: 'success' };
      }
    }
  }) as any;
}

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  root = mkdtempSync(join(tmpdir(), 'orgrt-xorg-cap-'));
  writeDef(root);
  rgState.checkOk = false;
  rgState.waitResolvers = [];
  rgState.queueShouldFail = false;
});

afterEach(async () => {
  for (const r of rgState.waitResolvers.splice(0)) r({ ok: false, reason: 'cleanup' });
  await activeDaemon?.stopAll().catch(() => {});
  activeDaemon = undefined;
  vi.unstubAllEnvs();
});

describe('cross-org deliver resource deferral', () => {
  it('stopOrg during resource deferral spawns nothing when capacity later recovers', async () => {
    const seen = new Map<string, string[]>();
    const daemon = new OrgDaemon(root, {
      forward: false,
      crossProcess: false,
      stopWaitMs: 100,
      queryFn: makeQuery(seen),
    });
    activeDaemon = daemon;

    const running = await daemon.startOrg('caporg');
    // deliver must return promptly via deferral, not block inline on waitForCapacity
    const receipt = await Promise.race([
      daemon.deliver('caporg', 'boss', 'worker', 'first', 'hello 1'),
      new Promise<string>((r) => setTimeout(() => r('TIMED_OUT'), 500)),
    ]);
    expect(receipt).not.toBe('TIMED_OUT');
    expect(receipt).toMatch(/queued for worker/);
    expect(running.agents.has('worker')).toBe(false);

    await daemon.stopOrg('caporg');
    rgState.checkOk = true;
    for (const r of rgState.waitResolvers.splice(0)) r({ ok: true });
    await new Promise((r) => setTimeout(r, 80));

    expect(running.agents.has('worker')).toBe(false);
    expect(seen.get('worker')).toBeUndefined();
  });

  it('delivers both concurrent messages after capacity recovers with no unresolved-assignee audit', async () => {
    const seen = new Map<string, string[]>();
    const daemon = new OrgDaemon(root, {
      forward: false,
      crossProcess: false,
      stopWaitMs: 100,
      queryFn: makeQuery(seen),
    });
    activeDaemon = daemon;

    const running = await daemon.startOrg('caporg');
    const r1 = await Promise.race([
      daemon.deliver('caporg', 'boss', 'worker', 's1', 'first msg'),
      new Promise<string>((r) => setTimeout(() => r('TIMED_OUT'), 500)),
    ]);
    expect(r1).not.toBe('TIMED_OUT');
    const r2 = await daemon.deliver('caporg', 'boss', 'worker', 's2', 'second msg');
    expect(r2).toMatch(/queued for worker/);

    // Creating a task while worker is deferred must NOT emit dispatch-assignee-unresolved
    dagCreateTask(daemon, 'caporg', 'boss', 'do work', 'worker', []);
    expect(
      running.busEvents().some((e) => e.reason === 'dispatch-assignee-unresolved'),
    ).toBe(false);

    rgState.checkOk = true;
    for (const r of rgState.waitResolvers.splice(0)) r({ ok: true });

    await vi.waitFor(
      () => {
        const msgs = seen.get('worker') ?? [];
        expect(msgs.some((m) => m.includes('first msg'))).toBe(true);
        expect(msgs.some((m) => m.includes('second msg'))).toBe(true);
      },
      { timeout: 5_000, interval: 20 },
    );
    await daemon.stopOrg('caporg');
  });

  it('restores pendingRoles when queueMessage fails under resource pressure', async () => {
    const seen = new Map<string, string[]>();
    const daemon = new OrgDaemon(root, {
      forward: false,
      crossProcess: false,
      stopWaitMs: 100,
      queryFn: makeQuery(seen),
    });
    activeDaemon = daemon;

    const running = await daemon.startOrg('caporg');
    rgState.queueShouldFail = true;
    const errReceipt = await Promise.race([
      daemon.deliver('caporg', 'boss', 'worker', 's1', 'will fail to queue'),
      new Promise<string>((r) => setTimeout(() => r('TIMED_OUT'), 500)),
    ]);
    expect(errReceipt).not.toBe('TIMED_OUT');
    expect(errReceipt).toMatch(/^ERROR: could not queue message/);
    expect(running.pendingRoles?.has('worker')).toBe(true);

    // Once disk and resources recover, worker can still be lazy-spawned
    rgState.queueShouldFail = false;
    rgState.checkOk = true;
    const okReceipt = await daemon.deliver('caporg', 'boss', 'worker', 's2', 'now delivers');
    expect(okReceipt).toBe('delivered to worker');
    expect(running.agents.has('worker')).toBe(true);
    await daemon.stopOrg('caporg');
  });
});
