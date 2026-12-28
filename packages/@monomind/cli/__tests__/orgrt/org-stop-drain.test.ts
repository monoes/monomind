// packages/@monomind/cli/__tests__/orgrt/org-stop-drain.test.ts
// Verifies stopOrg drain behavior: planned completion lets active turns finish,
// plain stopOrg aborts immediately, plain stopOrg during a drain cuts it short,
// and a smaller drainMs caps remaining drain time.

import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { pollStopfiles, waitForRunEnd } from '../../src/commands/org-poll.js';
import { captureCheckpoint, validateCheckpoint } from '../../src/orgrt/checkpoint.js';
import type { OrgDaemon } from '../../src/orgrt/daemon.js';
import {
  createHarness,
  dispatchPatch,
  gate,
  isFullyStopped,
  okTurn,
  readRuntime,
  sleepAbortable,
  stoppedState,
  TASK_TEXT,
  waitAbort,
  waitGateOrAbort,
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

  it('stopAll during a long completion drain ends the drain at once and leaves runtime stopped', async () => {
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
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 300_000, closedBy: 'org-complete' });
    await new Promise((r) => setTimeout(r, 50));

    const t0 = Date.now();
    const race = await Promise.race([
      daemon.stopAll().then(() => 'stopped'),
      new Promise<string>((r) => setTimeout(() => r('timed-out'), 1_500)),
    ]);
    const elapsed = Date.now() - t0;
    if (race === 'timed-out') await daemon.stopOrg('alpha');
    await drainPromise;

    expect(race).toBe('stopped');
    expect(elapsed).toBeLessThan(1_500);
    expect(model.abortedTurns('worker')).toBe(1);
    expect(isFullyStopped(daemon, 'alpha')).toBe(true);
    expect(readRuntime(root).status).toBe('stopped');
  }, 10_000);

  it('pollStopfiles stops a draining org when a stopfile is written and leaves runtime stopped', async () => {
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
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 300_000, closedBy: 'org-complete' });
    await new Promise((r) => setTimeout(r, 50));

    const stopfile = join(root, '.monomind/orgs/alpha/stop');
    writeFileSync(stopfile, '');
    const t0 = Date.now();
    const stopped = await pollStopfiles(root, daemon);
    const elapsed = Date.now() - t0;
    if (!stopped.includes('alpha')) await daemon.stopOrg('alpha');
    await drainPromise;

    expect(stopped).toEqual(['alpha']);
    expect(elapsed).toBeLessThan(1_500);
    expect(existsSync(stopfile)).toBe(false);
    expect(model.abortedTurns('worker')).toBe(1);
    expect(isFullyStopped(daemon, 'alpha')).toBe(true);
    expect(readRuntime(root).status).toBe('stopped');
  }, 10_000);

  it('waitForRunEnd stays armed during a completion drain and ends the drain on SIGINT', async () => {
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
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 300_000, closedBy: 'org-complete' });
    await new Promise((r) => setTimeout(r, 40));

    let ended: { stoppedManually: boolean; signal?: true } | undefined;
    const waitPromise = waitForRunEnd(root, 'alpha', daemon, 20).then((r) => {
      ended = r;
      return r;
    });
    await new Promise((r) => setTimeout(r, 80));
    const stillWaitingDuringDrain = ended === undefined;

    process.emit('SIGINT');
    const result = await waitPromise;
    const t0 = Date.now();
    await daemon.stopAll();
    if (!isFullyStopped(daemon, 'alpha')) await daemon.stopOrg('alpha');
    await drainPromise;
    const elapsed = Date.now() - t0;

    expect(stillWaitingDuringDrain).toBe(true);
    expect(result).toEqual({ stoppedManually: false, signal: true });
    expect(elapsed).toBeLessThan(1_500);
    expect(model.abortedTurns('worker')).toBe(1);
    expect(readRuntime(root).status).toBe('stopped');
  }, 10_000);

  it('stopOrg with drainMs finishes immediately when no turn is active', async () => {
    const { daemon, model } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else yield* okTurn(sessionId, 'done');
    });
    activeDaemon = daemon;

    await daemon.startOrg('alpha', TASK_TEXT);
    await vi.waitFor(() => expect(model.finishedBeforeStop('worker')).toBe(1), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 40));

    const t0 = Date.now();
    await daemon.stopOrg('alpha', { drainMs: 300_000, closedBy: 'org-complete' });
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(1_000);
    expect(readRuntime(root).status).toBe('stopped');
  }, 10_000);

  it('does not start a new turn for queued mail during drain and delivers it once on resume', async () => {
    const g = gate();
    const { daemon, model, boot } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'worker' && turn === 1) {
        await waitGateOrAbort(g.wait, signal, release.signal);
        yield* okTurn(sessionId, 'turn-1-done');
      } else yield* okTurn(sessionId, 'followup-done');
    });
    activeDaemon = daemon;

    const run = await boot();
    run.agents.get('worker')!.mailbox.push('[message from boss] subject: follow\n\nFOLLOWUP');
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 10_000, closedBy: 'org-complete' });
    g.open();
    await drainPromise;

    const beforeResume = (model.seenPrompts.get('worker') ?? []).filter((m) =>
      m.includes('FOLLOWUP'),
    ).length;
    expect(beforeResume).toBe(0);
    expect(model.startedTurns('worker')).toBe(1);
    const rt = readRuntime(root);
    const savedQueue: string[] = rt.checkpoint.roleState.worker.mailboxQueue;
    expect(savedQueue.filter((m) => m.includes('FOLLOWUP'))).toHaveLength(1);

    const resumed = await daemon.resumeOrg('alpha');
    expect(resumed).not.toBeNull();
    await vi.waitFor(
      () => {
        const afterResume = (model.seenPrompts.get('worker') ?? []).filter((m) =>
          m.includes('FOLLOWUP'),
        ).length;
        expect(afterResume).toBe(1);
      },
      { timeout: 5_000 },
    );
    await new Promise((r) => setTimeout(r, 150));
    const totalDeliveries = (model.seenPrompts.get('worker') ?? []).filter((m) =>
      m.includes('FOLLOWUP'),
    ).length;
    expect(totalDeliveries).toBe(1);
  }, 15_000);

  it('task closed during drain produces a valid post-drain checkpoint and resumes cleanly', async () => {
    const g = gate();
    let doneText = '';
    const { daemon, boot } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'worker' && turn === 1) {
        await waitGateOrAbort(g.wait, signal, release.signal);
        const res = (await tools
          .get('org_task_done')!
          .handler({ taskId: 'task-1', result: 'finished in drain' })) as { text: string };
        doneText = res.text;
        yield* okTurn(sessionId, 'done');
      } else yield* okTurn(sessionId, 'resumed');
    });
    activeDaemon = daemon;

    await boot();
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 10_000, closedBy: 'org-complete' });
    g.open();
    await drainPromise;

    expect(JSON.parse(doneText)).toMatchObject({ done: 'task-1' });
    const rt = readRuntime(root);
    expect(rt.status).toBe('stopped');
    expect(validateCheckpoint(rt.checkpoint)).toBe(true);
    expect(rt.checkpoint.tasks?.find((t: any) => t.id === 'task-1')?.status).toBe('done');

    const resumed = await daemon.resumeOrg('alpha');
    expect(resumed).not.toBeNull();
    expect(resumed!.taskDag?.get('task-1')?.status).toBe('done');
    expect(resumed!.agents.get('worker')?.status).toBe('running');
  }, 15_000);

  it('captureCheckpoint deep-copies task rows so later DAG mutations do not break its checksum', async () => {
    const { daemon, boot } = createHarness(root, release.signal, async function* ({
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

    const run = await boot();
    const t2 = run.taskDag!.add('second job', 'worker');
    const cp = captureCheckpoint(run, 'stopped');
    run.taskDag!.markRunning(t2.id);
    run.taskDag!.complete(t2.id, 'mutated after snapshot');

    expect(cp.tasks?.find((t) => t.id === t2.id)?.status).toBe('ready');
    expect(validateCheckpoint(cp)).toBe(true);
  }, 10_000);

  it('accepts org_send to the coordinator during drain, saves it once, and delivers it on resume', async () => {
    const g = gate();
    let sendReceipt = '';
    const { daemon, model, boot } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'worker' && turn === 1) {
        await waitGateOrAbort(g.wait, signal, release.signal);
        const res = (await tools
          .get('org_send')!
          .handler({ to: 'boss', subject: 'drain-report', message: 'final report from drain' })) as {
          text: string;
        };
        sendReceipt = res.text;
        yield* okTurn(sessionId, 'sent');
      } else yield* okTurn(sessionId, 'ok');
    });
    activeDaemon = daemon;

    await boot();
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 10_000, closedBy: 'org-complete' });
    g.open();
    await drainPromise;

    expect(sendReceipt).toBe('delivered to boss');
    expect(model.startedTurns('boss')).toBe(1);
    const rt = readRuntime(root);
    expect(validateCheckpoint(rt.checkpoint)).toBe(true);
    const bossQueue: string[] = rt.checkpoint.roleState.boss.mailboxQueue;
    expect(bossQueue.filter((m) => m.includes('final report from drain'))).toHaveLength(1);

    const resumed = await daemon.resumeOrg('alpha');
    expect(resumed).not.toBeNull();
    await vi.waitFor(
      () => {
        const bossPrompts = model.seenPrompts.get('boss') ?? [];
        expect(bossPrompts.some((m) => m.includes('final report from drain'))).toBe(true);
      },
      { timeout: 5_000 },
    );
  }, 15_000);
});
