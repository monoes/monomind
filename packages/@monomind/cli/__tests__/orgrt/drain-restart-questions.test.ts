// packages/@monomind/cli/__tests__/orgrt/drain-restart-questions.test.ts
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { OrgDaemon } from '../../src/orgrt/daemon.js';
import {
  createHarness,
  dispatchPatch,
  gate,
  okTurn,
  readRuntime,
  waitAbort,
} from './lifecycle-fake-model.js';

let root: string;
let activeDaemon: OrgDaemon | undefined;
let release: AbortController;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-r3-'));
  release = new AbortController();
});

afterEach(async () => {
  release.abort();
  await activeDaemon?.stopAll().catch(() => {});
  activeDaemon = undefined;
  vi.unstubAllEnvs();
});

describe('review 3 regressions', () => {
  it('delivers CANCELLED notice to replacement when a task is cancelled during mid-run respawn drain', async () => {
    let dispatched = false;
    let workerTurns = 0;
    const h = createHarness(
      root,
      release.signal,
      async function* ({ roleId, tools, signal, sessionId }) {
        if (roleId === 'boss' && !dispatched) {
          dispatched = true;
          yield* dispatchPatch(tools, sessionId);
        } else if (roleId === 'worker' && workerTurns++ === 0) {
          await waitAbort(signal, release.signal);
        } else {
          yield* okTurn(sessionId, 'ok');
        }
      },
      {
        runConfig: {
          session_scope: 'task',
          max_role_respawns: 2,
          respawn_start_timeout_ms: 300,
          respawn_drain_timeout_ms: 5_000,
        },
      },
    );
    activeDaemon = h.daemon;
    await h.boot();
    await vi.waitFor(() => expect(workerTurns).toBe(1), { timeout: 5_000 });

    const respawnPromise = h.daemon.respawnRole('alpha', 'boss', {
      roleId: 'worker',
      reason: 'stuck',
      briefing: 'take over',
    });
    await new Promise((r) => setTimeout(r, 100));
    h.daemon.dagCancelTask('alpha', 'boss', 'task-1', 'not needed');
    await respawnPromise;

    await vi.waitFor(
      () => {
        const replacementPrompts = (h.model.seenPrompts.get('worker') ?? []).slice(1);
        expect(replacementPrompts.some((m) => m.includes('CANCELLED'))).toBe(true);
      },
      { timeout: 5_000 },
    );
  }, 20_000);

  for (const mode of ['529', 'turnthrow', 'maxresult'] as const) {
    it(`does not redeliver a task finished during drain before ${mode}, while keeping other mail`, async () => {
      const g = gate();
      let workerTurns = 0;
      let dispatched = false;
      const h = createHarness(
        root,
        release.signal,
        async function* ({ roleId, tools, signal, sessionId }) {
          if (roleId === 'boss' && !dispatched) {
            dispatched = true;
            yield* dispatchPatch(tools, sessionId);
          } else if (roleId === 'worker' && workerTurns++ === 0) {
            await Promise.race([g.wait, waitAbort(signal, release.signal)]);
            await tools.get('org_task_done')!.handler({ taskId: 'task-1', result: 'ok' });
            if (mode === '529') throw new Error('529 overloaded_error');
            if (mode === 'turnthrow') throw new Error('Reached maximum number of turns (5)');
            yield {
              type: 'result',
              session_id: sessionId,
              subtype: 'error_max_turns',
              input_tokens: 1,
              output_tokens: 1,
            } as any;
          } else {
            yield* okTurn(sessionId, 'ok');
          }
        },
      );
      activeDaemon = h.daemon;
      const run = await h.boot();
      await vi.waitFor(() => expect(workerTurns).toBe(1), { timeout: 5_000 });
      run.agents.get('worker')!.mailbox.push('[message from boss] subject: note\n\nKEEP_OTHER_MAIL');

      const stopPromise = h.daemon.stopOrg('alpha', { drainMs: 10_000, closedBy: 'org-complete' });
      g.open();
      await stopPromise;

      const cp = readRuntime(root).checkpoint;
      expect(cp.tasks.find((t: any) => t.id === 'task-1').status).toBe('done');
      const savedQueue: string[] = cp.roleState.worker.mailboxQueue;
      expect(savedQueue.some((m) => m.includes('[task:task-1] write patch'))).toBe(false);
      expect(savedQueue.some((m) => m.includes('KEEP_OTHER_MAIL'))).toBe(true);

      const beforeResume = (h.model.seenPrompts.get('worker') ?? []).length;
      await h.daemon.resumeOrg('alpha');
      await vi.waitFor(
        () => {
          const after = (h.model.seenPrompts.get('worker') ?? []).slice(beforeResume);
          expect(after.some((m) => m.includes('KEEP_OTHER_MAIL'))).toBe(true);
        },
        { timeout: 5_000 },
      );
      await new Promise((r) => setTimeout(r, 150));
      const afterResume = (h.model.seenPrompts.get('worker') ?? []).slice(beforeResume);
      expect(afterResume.some((m) => m.includes('[task:task-1] write patch'))).toBe(false);
    }, 20_000);
  }

  it('drops queued assignments of tasks cancelled or failed during drain while keeping other mail', async () => {
    const g = gate();
    let workerTurns = 0;
    let dispatched = false;
    const h = createHarness(
      root,
      release.signal,
      async function* ({ roleId, tools, signal, sessionId }) {
        if (roleId === 'boss' && !dispatched) {
          dispatched = true;
          yield* dispatchPatch(tools, sessionId);
        } else if (roleId === 'worker' && workerTurns++ === 0) {
          await Promise.race([g.wait, waitAbort(signal, release.signal)]);
          yield* okTurn(sessionId, 'done-turn-1');
        } else {
          yield* okTurn(sessionId, 'ok');
        }
      },
    );
    activeDaemon = h.daemon;
    const run = await h.boot();
    await vi.waitFor(() => expect(workerTurns).toBe(1), { timeout: 5_000 });

    const t2 = run.taskDag!.add('second task', 'worker');
    const t3 = run.taskDag!.add('third task', 'worker');
    run.taskDag!.markRunning(t2.id);
    run.taskDag!.markRunning(t3.id);
    const wBox = run.agents.get('worker')!.mailbox;
    wBox.push(`[task:${t2.id}] second task\n\n[task:${t3.id}] third task`);
    wBox.push('[message from boss] subject: stay\n\nSTAY_AFTER_CANCEL');

    const stopPromise = h.daemon.stopOrg('alpha', { drainMs: 10_000, closedBy: 'org-complete' });
    h.daemon.dagCancelTask('alpha', 'boss', t2.id, 'obsolete');
    run.taskDag!.fail(t3.id, 'no longer valid');
    g.open();
    await stopPromise;

    const savedQueue: string[] = readRuntime(root).checkpoint.roleState.worker.mailboxQueue;
    expect(savedQueue.some((m) => m.includes(`[task:${t2.id}] second task`))).toBe(false);
    expect(savedQueue.some((m) => m.includes(`[task:${t3.id}] third task`))).toBe(false);
    expect(savedQueue.some((m) => m.includes('STAY_AFTER_CANCEL'))).toBe(true);
    expect(savedQueue.some((m) => m.includes(`[task:${t2.id}] CANCELLED`))).toBe(true);

    const beforeResume = (h.model.seenPrompts.get('worker') ?? []).length;
    await h.daemon.resumeOrg('alpha');
    await vi.waitFor(
      () => {
        const after = (h.model.seenPrompts.get('worker') ?? []).slice(beforeResume);
        expect(after.some((m) => m.includes('STAY_AFTER_CANCEL'))).toBe(true);
      },
      { timeout: 5_000 },
    );
    await new Promise((r) => setTimeout(r, 150));
    const afterResume = (h.model.seenPrompts.get('worker') ?? []).slice(beforeResume);
    expect(afterResume.some((m) => m.includes(`[task:${t2.id}] second task`))).toBe(false);
    expect(afterResume.some((m) => m.includes(`[task:${t3.id}] third task`))).toBe(false);
  }, 20_000);

  it('gives the restarted coordinator one notice of a worker that crashed during the backoff', async () => {
    const workerCrash = gate();
    let bossTurns = 0;
    let workerTurns = 0;
    const fatal = (message: string) => Object.assign(new Error(message), { fatal: true });
    const h = createHarness(
      root,
      release.signal,
      async function* ({ roleId, tools, signal, sessionId }) {
        if (roleId === 'boss' && bossTurns++ === 0) {
          yield* dispatchPatch(tools, sessionId);
        } else if (roleId === 'boss' && bossTurns === 2) {
          throw fatal('boom-boss');
        } else if (roleId === 'worker' && workerTurns++ === 0) {
          await Promise.race([workerCrash.wait, waitAbort(signal, release.signal)]);
          throw fatal('boom-worker');
        } else {
          yield* okTurn(sessionId, 'ok');
        }
      },
    );
    activeDaemon = h.daemon;
    h.daemon.opts.bossRestartBackoffMs = [500, 500];
    const run = await h.boot();
    await vi.waitFor(() => expect(workerTurns).toBe(1), { timeout: 5_000 });
    await h.daemon.deliver('alpha', 'boss', 'worker', 'note', 'UNREAD_MAIL');
    run.agents.get('boss')!.mailbox.push('[message from worker] subject: s\n\ngo');
    await vi.waitFor(() => expect(run.bossRestartScheduled).toBe(true), { timeout: 5_000 });
    workerCrash.open();

    const bossSaw = () => h.model.seenPrompts.get('boss') ?? [];
    const notices = () => bossSaw().filter((m) => m.includes('boom-worker'));
    await vi.waitFor(() => expect(notices()).toHaveLength(1), { timeout: 5_000 });
    expect(h.daemon.getOrg('alpha')).not.toBe(run);
    await new Promise((r) => setTimeout(r, 150));
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain('task-1');
    const all = [...bossSaw(), ...(h.model.seenPrompts.get('worker') ?? [])];
    expect(all.filter((m) => m.includes('UNREAD_MAIL'))).toEqual(notices());
  }, 20_000);
});
