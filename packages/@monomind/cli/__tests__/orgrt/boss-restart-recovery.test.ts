// packages/@monomind/cli/__tests__/orgrt/boss-restart-recovery.test.ts
// Verifies boss-restart recovery behaviors using the real OrgDaemon with fake providers.

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import {
  createHarness,
  dispatchPatch,
  okTurn,
  readRuntime,
  TASK_TEXT,
} from './lifecycle-fake-model.js';

let activeDaemon: OrgDaemon | undefined;
let release: AbortController;
let root: string;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-boss-rec-'));
  release = new AbortController();
});

afterEach(async () => {
  release.abort();
  await activeDaemon?.stopAll().catch(() => {});
  activeDaemon = undefined;
  vi.unstubAllEnvs();
});

describe('coordinator restart revives crashed workers', () => {
  it('revives a terminally crashed worker on coordinator restart and preserves restart counter and limit', async () => {
    let firstRun: ReturnType<OrgDaemon['getOrg']>;
    let workerShouldFail = true;
    const { daemon, model } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1 && (!firstRun || daemon.getOrg('alpha') === firstRun)) {
        yield* dispatchPatch(tools, sessionId);
      } else if (roleId === 'worker') {
        if (workerShouldFail) {
          throw new Error('transient worker outage');
        }
        yield* okTurn(sessionId, 'worker alive again');
      } else {
        yield* okTurn(sessionId, 'boss ok');
      }
    });
    activeDaemon = daemon;

    firstRun = await daemon.startOrg('alpha', TASK_TEXT);
    // Wait until worker exhausts retries and crashes terminally.
    await vi.waitFor(
      () => expect(firstRun!.agents.get('worker')?.status).toBe('crashed'),
      { timeout: 5_000 },
    );
    expect(firstRun.agents.get('worker')?.mailbox.isClosed).toBe(true);
    expect(firstRun.taskDag?.get('task-1')?.status).toBe('failed');
    const refusedBefore = await daemon.deliver('alpha', 'boss', 'worker', 'ping', 'before restart');
    expect(refusedBefore).toContain('crashed and will not recover');

    // Now the worker's provider is healthy again, and the coordinator restarts.
    workerShouldFail = false;
    const workerTurnsBeforeRestart = model.startedTurns('worker');
    daemon.scheduleBossRestart('alpha');
    await vi.waitFor(
      () => {
        const cur = daemon.getOrg('alpha');
        expect(cur && cur !== firstRun).toBeTruthy();
      },
      { timeout: 8_000 },
    );

    const restarted = daemon.getOrg('alpha')!;
    expect(restarted.agents.get('worker')?.status).toBe('running');
    expect(restarted.agents.get('worker')?.mailbox.isClosed).toBe(false);
    // Restart counter incremented by 1 and still bounded by MAX_BOSS_RESTARTS.
    expect(daemon.bossRestartCounts.get('alpha')).toBe(1);
    // Failed task-1 stays failed and was NOT replayed into the revived worker.
    expect(restarted.taskDag?.get('task-1')?.status).toBe('failed');
    await new Promise((r) => setTimeout(r, 150));
    expect(model.startedTurns('worker')).toBe(workerTurnsBeforeRestart);

    // Mail to the revived worker is accepted and processed.
    const receipt = await daemon.deliver('alpha', 'boss', 'worker', 'check', 'REVIVED_WORKER_PING');
    expect(receipt).toBe('delivered to worker');
    await vi.waitFor(
      () =>
        expect(
          (model.seenPrompts.get('worker') ?? []).some((m) => m.includes('REVIVED_WORKER_PING')),
        ).toBe(true),
      { timeout: 5_000 },
    );

    // Verify MAX_BOSS_RESTARTS still enforces the limit: one more restart succeeds, then stops.
    daemon.scheduleBossRestart('alpha');
    await vi.waitFor(
      () => {
        const cur = daemon.getOrg('alpha');
        expect(cur && cur !== restarted).toBeTruthy();
      },
      { timeout: 8_000 },
    );
    expect(daemon.bossRestartCounts.get('alpha')).toBe(OrgDaemon.MAX_BOSS_RESTARTS);

    daemon.scheduleBossRestart('alpha');
    await vi.waitFor(() => expect(daemon.getOrg('alpha')).toBeUndefined(), { timeout: 5_000 });
    await vi.waitFor(() => expect(daemon.stopping.has('alpha')).toBe(false), { timeout: 5_000 });
    expect(readRuntime(root).closedBy).toBe('boss-restart-exhausted');
  }, 20_000);
});
