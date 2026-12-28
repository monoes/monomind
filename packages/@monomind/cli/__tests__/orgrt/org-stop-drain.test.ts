// packages/@monomind/cli/__tests__/orgrt/org-stop-drain.test.ts
// Verifies stopOrg drain behavior: planned completion lets active turns finish,
// plain stopOrg aborts immediately, plain stopOrg during a drain cuts it short,
// and a smaller drainMs caps remaining drain time.

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { OrgDaemon } from '../../src/orgrt/daemon.js';
import {
  createHarness,
  dispatchPatch,
  isFullyStopped,
  okTurn,
  sleepAbortable,
  stoppedState,
  TASK_TEXT,
  waitAbort,
} from './lifecycle-fake-model.js';

let activeDaemon: OrgDaemon | undefined;
let release: AbortController;
let root: string;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-stop-drain-'));
  release = new AbortController();
});

afterEach(async () => {
  release.abort();
  await activeDaemon?.stopAll().catch(() => {});
  activeDaemon = undefined;
  vi.unstubAllEnvs();
});

describe('org-stop turn drain', () => {
  it('org-complete during a 2s fake turn lets the turn finish', async () => {
    const { daemon, model } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) {
        yield* dispatchPatch(tools, sessionId);
      } else if (roleId === 'worker' && turn === 1) {
        await tools
          .get('org_send')!
          .handler({ to: 'boss', subject: 'progress', message: 'working on patch' });
        await sleepAbortable(2_000, signal, release.signal);
        await tools.get('org_task_done')!.handler({ taskId: 'task-1', result: 'done' });
        yield* okTurn(sessionId, 'completed');
      } else if (roleId === 'boss' && turn === 2) {
        await tools.get('org_complete')!.handler({ outcome: 'achieved', summary: 'shipped' });
        yield* okTurn(sessionId, 'closing');
      }
    });
    activeDaemon = daemon;

    const running = await daemon.startOrg('alpha', TASK_TEXT);
    await vi.waitFor(() => expect(isFullyStopped(daemon, 'alpha')).toBe(true), { timeout: 8_000 });
    const { rt, data } = stoppedState(root, running.run);
    expect(rt.closedBy).toBe('org-complete');
    expect(model.finishedBeforeStop('worker')).toBe(1);
    expect(model.abortedTurns('worker')).toBe(0);
    expect(data.openTasks).toEqual([]);
  }, 15_000);

  it('plain stopOrg aborts an active turn at once', async () => {
    const { daemon, model, boot } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'worker') await waitAbort(signal, release.signal);
    });
    activeDaemon = daemon;

    await boot();
    const t0 = Date.now();
    await daemon.stopOrg('alpha');
    const elapsed = Date.now() - t0;
    expect(model.abortedTurns('worker')).toBe(1);
    expect(model.finishedBeforeStop('worker')).toBe(0);
    expect(elapsed).toBeLessThan(1_000);
  }, 10_000);

  it('plain stopOrg during an active drain cuts it short within stopWaitMs', async () => {
    const { daemon, model, boot } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'worker') await waitAbort(signal, release.signal);
    });
    activeDaemon = daemon;

    await boot();
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 30_000, closedBy: 'org-complete' });
    await new Promise((r) => setTimeout(r, 80));
    expect(model.abortedTurns('worker')).toBe(0);

    const t0 = Date.now();
    await daemon.stopOrg('alpha');
    await drainPromise;
    const elapsed = Date.now() - t0;

    expect(model.abortedTurns('worker')).toBe(1);
    expect(elapsed).toBeLessThan(1_000);
  }, 10_000);

  it('stopOrg with a smaller drainMs during a drain caps the remaining wait', async () => {
    const { daemon, model, boot } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'worker') await waitAbort(signal, release.signal);
    });
    activeDaemon = daemon;

    await boot();
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 30_000, closedBy: 'org-complete' });
    await new Promise((r) => setTimeout(r, 50));

    const t0 = Date.now();
    await daemon.stopOrg('alpha', { drainMs: 120, closedBy: 'scheduled-deadline' });
    await drainPromise;
    const elapsed = Date.now() - t0;

    expect(model.abortedTurns('worker')).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(80);
    expect(elapsed).toBeLessThan(1_500);
  }, 10_000);
});
