// packages/@monomind/cli/__tests__/orgrt/org-stop-drain-recovery.test.ts
// Verifies drain error handling, cross-org delivery during drain, and mid-drain
// checkpoint persistence using the real OrgDaemon with fake providers.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { validateCheckpoint } from '../../src/orgrt/checkpoint.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { peekInbox } from '../../src/orgrt/inbox.js';
import {
  createFakeModel,
  createHarness,
  dispatchPatch,
  gate,
  okTurn,
  readRuntime,
  TASK_TEXT,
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
  root = mkdtempSync(join(tmpdir(), 'orgrt-drain-rec-'));
  release = new AbortController();
});

afterEach(async () => {
  release.abort();
  await activeDaemon?.stopAll().catch(() => {});
  activeDaemon = undefined;
  vi.unstubAllEnvs();
});

describe('drain transient and turn-limit recovery', () => {
  it.each([
    ['529 overloaded', () => new Error('529 overloaded_error')],
    ['429 rate limit', () => Object.assign(new Error('provider rate limit (429)'), { fatal: true })],
    ['network disconnect', () => new Error('ECONNRESET: socket hang up')],
    ['thrown turn limit', () => new Error('Reached maximum number of turns')],
  ])(
    'worker %s during completion drain stays resumable, keeps mail, and redoes its task once on resume',
    async (_label, makeErr) => {
      const g = gate();
      let workerCalls = 0;
      const { daemon, model, boot } = createHarness(root, release.signal, async function* ({
        roleId,
        turn,
        tools,
        signal,
        sessionId,
      }) {
        if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
        else if (roleId === 'worker') {
          workerCalls++;
          if (workerCalls === 1) {
            await waitGateOrAbort(g.wait, signal, release.signal);
            throw makeErr();
          }
          await tools.get('org_task_done')!.handler({ taskId: 'task-1', result: 'redone ok' });
          yield* okTurn(sessionId, 'done');
        } else {
          yield* okTurn(sessionId, 'ok');
        }
      });
      activeDaemon = daemon;

      const run = await boot();
      run.agents.get('worker')!.mailbox.push('[message from boss] subject: note\n\nKEEP_THIS_MAIL');
      const drainPromise = daemon.stopOrg('alpha', { drainMs: 10_000, closedBy: 'org-complete' });
      g.open();
      await drainPromise;

      const rt = readRuntime(root);
      expect(rt.checkpoint.roleState.worker.status).toBe('stopped');
      expect(rt.checkpoint.roleState.worker.mailboxClosed).toBe(false);
      expect(rt.checkpoint.roleState.worker.mailboxQueue.some((m: string) => m.includes('KEEP_THIS_MAIL'))).toBe(
        true,
      );
      expect(rt.checkpoint.tasks.find((t: any) => t.id === 'task-1')?.status).not.toBe('failed');

      const resumed = await daemon.resumeOrg('alpha');
      expect(resumed).not.toBeNull();
      expect(resumed!.agents.get('worker')?.status).toBe('running');
      const sendReceipt = await daemon.deliver('alpha', 'boss', 'worker', 'ping', 'alive?');
      expect(sendReceipt).toBe('delivered to worker');

      await vi.waitFor(
        () => expect(resumed!.taskDag?.get('task-1')?.status).toBe('done'),
        { timeout: 5_000 },
      );
      await vi.waitFor(
        () =>
          expect(
            (model.seenPrompts.get('worker') ?? []).some((m) => m.includes('KEEP_THIS_MAIL')),
          ).toBe(true),
        { timeout: 5_000 },
      );
      await new Promise((r) => setTimeout(r, 150));
      // Task assignment was seen once in run 1 + once on resume (not double-dispatched on resume).
      const taskDispatches = (model.seenPrompts.get('worker') ?? []).filter((m) =>
        m.includes('[task:task-1]'),
      );
      expect(taskDispatches).toHaveLength(2);
    },
    15_000,
  );

  it('worker error_max_turns result during drain keeps role resumable and redoes its running task once', async () => {
    const g = gate();
    let workerCalls = 0;
    const { daemon, model, boot } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'worker') {
        workerCalls++;
        if (workerCalls === 1) {
          await waitGateOrAbort(g.wait, signal, release.signal);
          yield { type: 'assistant', session_id: sessionId, text: 'still working' };
          yield {
            type: 'result',
            session_id: sessionId,
            subtype: 'error_max_turns',
            input_tokens: 5,
            output_tokens: 5,
          };
          return;
        }
        await tools.get('org_task_done')!.handler({ taskId: 'task-1', result: 'completed' });
        yield* okTurn(sessionId, 'done');
      } else {
        yield* okTurn(sessionId, 'ok');
      }
    });
    activeDaemon = daemon;

    await boot();
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 10_000, closedBy: 'org-complete' });
    g.open();
    await drainPromise;

    const rt = readRuntime(root);
    expect(rt.checkpoint.roleState.worker.status).toBe('stopped');
    expect(rt.checkpoint.roleState.worker.mailboxClosed).toBe(false);
    expect(rt.checkpoint.tasks.find((t: any) => t.id === 'task-1')?.status).toBe('ready');

    const resumed = await daemon.resumeOrg('alpha');
    expect(resumed).not.toBeNull();
    await vi.waitFor(
      () => expect(resumed!.taskDag?.get('task-1')?.status).toBe('done'),
      { timeout: 5_000 },
    );
    await new Promise((r) => setTimeout(r, 150));
    const taskDispatches = (model.seenPrompts.get('worker') ?? []).filter((m) =>
      m.includes('[task:task-1]'),
    );
    expect(taskDispatches).toHaveLength(2);
  }, 15_000);

  it('coordinator 529 during completion drain stays resumable and comes back alive on resume', async () => {
    const g = gate();
    let bossCalls = 0;
    const { daemon, model } = createHarness(root, release.signal, async function* ({
      roleId,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss') {
        bossCalls++;
        if (bossCalls === 1) {
          await waitGateOrAbort(g.wait, signal, release.signal);
          throw new Error('529 overloaded_error');
        }
        yield* okTurn(sessionId, 'boss back');
      } else {
        yield* okTurn(sessionId, 'ok');
      }
    });
    activeDaemon = daemon;

    const run = await daemon.startOrg('alpha', TASK_TEXT);
    await vi.waitFor(() => expect(model.startedTurns('boss')).toBe(1), { timeout: 5_000 });
    run.agents.get('boss')!.mailbox.push('[message from worker] subject: status\n\nBOSS_MAIL');
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 10_000, closedBy: 'org-complete' });
    g.open();
    await drainPromise;

    const rt = readRuntime(root);
    expect(rt.checkpoint.roleState.boss.status).toBe('stopped');
    expect(rt.checkpoint.roleState.boss.mailboxClosed).toBe(false);

    const resumed = await daemon.resumeOrg('alpha');
    expect(resumed).not.toBeNull();
    expect(resumed!.agents.get('boss')?.status).toBe('running');
    expect(resumed!.agents.get('boss')?.mailbox.isClosed).toBe(false);
    await vi.waitFor(
      () => expect((model.seenPrompts.get('boss') ?? []).some((m) => m.includes('BOSS_MAIL'))).toBe(true),
      { timeout: 5_000 },
    );
  }, 15_000);

  it('lasting fatal error during completion drain still crashes the worker and fails its task', async () => {
    const g = gate();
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
        throw Object.assign(new Error('HTTP 401: Invalid API key'), { fatal: true });
      } else {
        yield* okTurn(sessionId, 'ok');
      }
    });
    activeDaemon = daemon;

    await boot();
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 10_000, closedBy: 'org-complete' });
    g.open();
    await drainPromise;

    const rt = readRuntime(root);
    expect(rt.checkpoint.roleState.worker.status).toBe('crashed');
    expect(rt.checkpoint.roleState.worker.mailboxClosed).toBe(true);
    expect(rt.checkpoint.tasks.find((t: any) => t.id === 'task-1')?.status).toBe('failed');
  }, 15_000);
});

describe('cross-org mail to a draining org', () => {
  it('queues mail from another org into inbox.jsonl and wakes the org after drain, while same-org mail stays in the drain checkpoint', async () => {
    const g = gate();
    let workerCalls = 0;
    let sameOrgReceipt = '';
    const { daemon, model, boot } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'worker') {
        workerCalls++;
        if (workerCalls === 1) {
          await waitGateOrAbort(g.wait, signal, release.signal);
          const r = (await tools
            .get('org_send')!
            .handler({ to: 'boss', subject: 'same-org', message: 'SAME_ORG_DRAIN_NOTE' })) as {
            text: string;
          };
          sameOrgReceipt = r.text;
          yield* okTurn(sessionId, 'finished');
        } else {
          yield* okTurn(sessionId, 'ok');
        }
      } else {
        yield* okTurn(sessionId, 'ok');
      }
    });
    activeDaemon = daemon;

    // Also define a second org ("beta") so cross-org delivery is realistic.
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(
      join(root, '.monomind/orgs/beta.json'),
      JSON.stringify({
        name: 'beta',
        goal: 'sender org',
        run_config: { idle_minutes: 0 },
        roles: [
          {
            id: 'boss',
            title: 'Boss',
            type: 'boss',
            reports_to: null,
            budget_usd: 5,
            policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] },
          },
        ],
      }),
    );

    const first = await boot();
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 10_000, closedBy: 'org-complete' });
    await new Promise((r) => setTimeout(r, 40));

    // Mail from ANOTHER org ("beta:boss") to draining "alpha:boss" must go to inbox.jsonl, not the draining mailbox.
    const crossReceipt = await daemon.deliver(
      'beta',
      'boss',
      'alpha:boss',
      'handoff',
      'CROSS_ORG_DRAIN_PAYLOAD',
    );
    expect(crossReceipt).toContain('queued for alpha:boss');
    expect(peekInbox(root, 'alpha').some((m) => m.body.includes('CROSS_ORG_DRAIN_PAYLOAD'))).toBe(
      true,
    );
    expect(
      first.agents
        .get('boss')!
        .mailbox.serialize()
        .queue.some((m) => m.includes('CROSS_ORG_DRAIN_PAYLOAD')),
    ).toBe(false);

    // Let the drain finish (worker sends same-org mail to boss during drain).
    g.open();
    await drainPromise;
    expect(sameOrgReceipt).toBe('delivered to boss');
    expect(peekInbox(root, 'alpha').some((m) => m.body.includes('SAME_ORG_DRAIN_NOTE'))).toBe(false);
    expect(
      first.agents
        .get('boss')!
        .mailbox.serialize()
        .queue.some((m) => m.includes('SAME_ORG_DRAIN_NOTE')),
    ).toBe(true);

    // autoWake starts a new run of alpha after the drain ends and delivers the queued cross-org mail once.
    await vi.waitFor(
      () => {
        const cur = daemon.getOrg('alpha');
        expect(cur && cur.run !== first.run).toBeTruthy();
        expect(
          (model.seenPrompts.get('boss') ?? []).some((m) => m.includes('CROSS_ORG_DRAIN_PAYLOAD')),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );
    const deliveries = (model.seenPrompts.get('boss') ?? []).filter((m) =>
      m.includes('CROSS_ORG_DRAIN_PAYLOAD'),
    );
    expect(deliveries).toHaveLength(1);
    expect(existsSync(join(root, '.monomind/orgs/alpha/runtime.json'))).toBe(true);
    expect(readFileSync(join(root, '.monomind/orgs/alpha/runtime.json'), 'utf8')).not.toContain(
      'CROSS_ORG_DRAIN_PAYLOAD',
    );
  }, 15_000);
});

describe('mid-drain checkpoint persistence', () => {
  it('saves runtime.json during drain after org_task_done and delivered mail so kill -9 loses neither and resume does not redo closed tasks', async () => {
    const startWork = gate();
    const keepDraining = gate();
    const workDone = gate();
    let doneReceipt = '';
    let sendReceipt = '';

    const { daemon, boot } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'worker' && turn === 1) {
        await waitGateOrAbort(startWork.wait, signal, release.signal);
        const doneRes = (await tools
          .get('org_task_done')!
          .handler({ taskId: 'task-1', result: 'closed mid-drain' })) as { text: string };
        doneReceipt = doneRes.text;
        const sendRes = (await tools
          .get('org_send')!
          .handler({ to: 'boss', subject: 'mid-drain', message: 'MID_DRAIN_DELIVERED_MSG' })) as {
          text: string;
        };
        sendReceipt = sendRes.text;
        workDone.open();
        // Stay inside the active turn so the drain is still open when we inspect disk state.
        await waitGateOrAbort(keepDraining.wait, signal, release.signal);
        yield* okTurn(sessionId, 'done');
      } else {
        yield* okTurn(sessionId, 'ok');
      }
    });
    activeDaemon = daemon;

    await boot();
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 30_000, closedBy: 'org-complete' });
    await new Promise((r) => setTimeout(r, 40));

    // Let worker close task-1 and send mail to boss while drain remains open.
    startWork.open();
    await workDone.wait;
    expect(JSON.parse(doneReceipt)).toMatchObject({ done: 'task-1' });
    expect(sendReceipt).toBe('delivered to boss');

    // Snapshot runtime.json RIGHT NOW while drain is still active (exact state kill -9 would leave).
    const rtRaw = readFileSync(join(root, '.monomind/orgs/alpha/runtime.json'), 'utf8');
    const rtMidDrain = JSON.parse(rtRaw);
    expect(validateCheckpoint(rtMidDrain.checkpoint)).toBe(true);
    expect(rtMidDrain.checkpoint.tasks?.find((t: any) => t.id === 'task-1')?.status).toBe('done');
    expect(
      rtMidDrain.checkpoint.roleState.boss.mailboxQueue.some((m: string) =>
        m.includes('MID_DRAIN_DELIVERED_MSG'),
      ),
    ).toBe(true);

    // End the first daemon cleanly, then restore the mid-drain kill -9 snapshot and resume with a fresh daemon.
    keepDraining.open();
    await drainPromise;
    writeFileSync(join(root, '.monomind/orgs/alpha/runtime.json'), rtRaw);

    const resumedModel = createFakeModel(async function* ({ sessionId }) {
      yield* okTurn(sessionId, 'resumed');
    }, release.signal);
    const freshDaemon = new OrgDaemon(root, {
      runner: resumedModel.runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 60,
    });
    activeDaemon = freshDaemon;
    const resumed = await freshDaemon.resumeOrg('alpha');
    expect(resumed).not.toBeNull();
    expect(resumed!.taskDag?.get('task-1')?.status).toBe('done');
    await vi.waitFor(
      () =>
        expect(
          (resumedModel.seenPrompts.get('boss') ?? []).some((m) =>
            m.includes('MID_DRAIN_DELIVERED_MSG'),
          ),
        ).toBe(true),
      { timeout: 5_000 },
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(resumedModel.startedTurns('worker')).toBe(0);
  }, 15_000);

  it('combines a burst of accepted messages during drain into fewer runtime.json writes while persisting all of them', async () => {
    const keepDraining = gate();
    const { daemon, boot } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      signal,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'worker' && turn === 1) {
        await waitGateOrAbort(keepDraining.wait, signal, release.signal);
        yield* okTurn(sessionId, 'done');
      } else {
        yield* okTurn(sessionId, 'ok');
      }
    });
    activeDaemon = daemon;

    await boot();
    const drainPromise = daemon.stopOrg('alpha', { drainMs: 30_000, closedBy: 'org-complete' });
    await new Promise((r) => setTimeout(r, 40));

    const persistSpy = vi.spyOn(daemon, 'persistState');
    const receipts = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        daemon.deliver('alpha', 'worker', 'boss', `burst-${i}`, `BURST_MSG_${i}`),
      ),
    );
    expect(receipts.every((r) => r === 'delivered to boss')).toBe(true);
    expect(persistSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(persistSpy.mock.calls.length).toBeLessThan(8);

    const rt = readRuntime(root);
    expect(validateCheckpoint(rt.checkpoint)).toBe(true);
    for (let i = 0; i < 8; i++) {
      expect(
        rt.checkpoint.roleState.boss.mailboxQueue.some((m: string) => m.includes(`BURST_MSG_${i}`)),
      ).toBe(true);
    }

    keepDraining.open();
    await drainPromise;
  }, 15_000);
});
