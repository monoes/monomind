// packages/@monomind/cli/__tests__/orgrt/lifecycle-matrix.test.ts
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { classifyRunEnd, runEndLine } from '../../src/commands/org-run-end.js';
import type { OrgDaemon, RunningOrg } from '../../src/orgrt/daemon.js';
import { dagCreateTask } from '../../src/orgrt/decisions.js';
import { peekInbox } from '../../src/orgrt/inbox.js';
import { summarizeRun } from '../../src/orgrt/reporting.js';
import {
  createHarness,
  dispatchPatch,
  errTurn,
  gate,
  isFullyStopped,
  okTurn,
  readRuntime,
  sleepAbortable,
  stoppedState,
  TASK_TEXT,
  type TurnHandler,
  WAIT,
  waitAbort,
  waitGateOrAbort,
  waitReleaseOnly,
} from './lifecycle-fake-model.js';

interface MatrixRow {
  ending: string;
  failsToday: boolean;
  pendingFix?: string;
  run: () => Promise<void>;
}

let activeDaemon: OrgDaemon | undefined;
let release: AbortController;
let root: string;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-lifecycle-matrix-'));
  release = new AbortController();
});

afterEach(async () => {
  release.abort();
  await activeDaemon?.stopAll().catch(() => {});
  activeDaemon = undefined;
  vi.unstubAllEnvs();
});

function setup(onTurn: TurnHandler, opts?: Parameters<typeof createHarness>[3]) {
  const h = createHarness(root, release.signal, onTurn, opts);
  activeDaemon = h.daemon;
  return h;
}

const ENDINGS: MatrixRow[] = [
  {
    ending: 'org_complete',
    failsToday: true,
    pendingFix: 'let an in-flight sibling turn finish during the org_complete drain window',
    async run() {
      const { daemon, model, startSpy } = setup(
        async function* ({ roleId, turn, tools, signal, sessionId }) {
          if (roleId === 'boss' && turn === 1) {
            yield* dispatchPatch(tools, sessionId);
          } else if (roleId === 'worker' && turn === 1) {
            await tools
              .get('org_send')!
              .handler({ to: 'boss', subject: 'progress', message: 'mid-turn build' });
            await sleepAbortable(1_300, signal, release.signal);
            await tools.get('org_task_done')!.handler({ taskId: 'task-1', result: 'patch ready' });
            yield* okTurn(sessionId, 'completed');
          } else if (roleId === 'boss' && turn === 2) {
            await tools.get('org_complete')!.handler({ outcome: 'achieved', summary: 'shipped' });
            yield* okTurn(sessionId, 'closing');
          }
        },
      );
      const running = await daemon.startOrg('alpha', TASK_TEXT);
      await vi.waitFor(() => expect(isFullyStopped(daemon, 'alpha')).toBe(true), WAIT);
      const { rt, events, data } = stoppedState(root, running.run);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(rt.closedBy).toBe('org-complete');
      expect(model.startedTurns('worker')).toBe(1);
      expect(model.finishedBeforeStop('worker')).toBe(1);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(data.openTasks).toEqual([]);
      expect(peekInbox(root, 'alpha')).toEqual([]);
      expect(rt.checkpoint.roleState.worker.mailboxQueue).toEqual([]);
      expect(summarizeRun(events).outcome?.status).toBe('achieved');
    },
  },
  {
    ending: 'manual stop',
    failsToday: false,
    async run() {
      const { daemon, model, startSpy, boot } = setup(
        async function* ({ roleId, turn, tools, signal, sessionId }) {
          if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
          else if (roleId === 'worker') await waitAbort(signal, release.signal);
        },
      );
      const running = await boot();
      await daemon.deliver('alpha', 'boss', 'worker', 'followup', 'extra constraint');
      await daemon.stopOrg('alpha');
      const { rt, events, data } = stoppedState(root, running.run);
      const queue: string[] = rt.checkpoint.roleState.worker.mailboxQueue;
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(rt.closedBy).toBeUndefined();
      expect(model.startedTurns('worker')).toBe(1);
      expect(model.finishedBeforeStop('worker')).toBe(0);
      expect(model.abortedTurns('worker')).toBe(1);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(data.openTasks).toMatchObject([{ id: 'task-1', assignee: 'worker', status: 'running' }]);
      expect(queue.some((m) => m.includes('extra constraint'))).toBe(true);
      expect(classifyRunEnd({ final: rt, events, stoppedManually: true })).toEqual({
        kind: 'stopped',
        detail: 'org stop',
      });
    },
  },
  {
    ending: 'budget close',
    failsToday: false,
    async run() {
      const { daemon, model, startSpy, waitBoss } = setup(
        async function* ({ roleId, turn, tools, sessionId }) {
          if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
          else if (roleId === 'worker' && turn === 1) yield* okTurn(sessionId, 'working', 1.25);
          else if (roleId === 'boss') yield* okTurn(sessionId, 'noted');
        },
        { workerExtra: { budget_usd: 1 } },
      );
      const running = await daemon.startOrg('alpha', TASK_TEXT);
      const closed = () => running.agents.get('worker')?.mailbox.closeReason;
      await vi.waitFor(() => expect(closed()).toBe('usd-budget'), WAIT);
      const receipt = await daemon.deliver('alpha', 'boss', 'worker', 'followup', 'after budget');
      await waitBoss('[budget] "worker" was closed');
      const states = running.taskDag!.all().map((t) => `${t.id}:${t.status}:${!!t.heldForAssignee}`);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(readRuntime(root).closedBy).toBeUndefined();
      expect(model.finishedBeforeStop('worker')).toBe(1);
      expect(running.runTask).toBe(TASK_TEXT);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(states).toEqual(['task-1:blocked:true']);
      expect(receipt).toMatch(/queued to inbox/);
      expect(peekInbox(root, 'alpha').map((m) => m.body)).toEqual(['after budget']);
      expect(model.seenPrompts.get('boss')?.some((m) => m.includes('budget_usd exhausted'))).toBe(true);
    },
  },
  {
    ending: 'login failure',
    failsToday: false,
    async run() {
      const authError = 'Authentication failed: invalid credentials, run login';
      const g = gate();
      const { daemon, model, startSpy } = setup(async function* ({ roleId, signal }) {
        if (roleId === 'worker') return await waitAbort(signal, release.signal);
        await g.wait;
        throw Object.assign(new Error(authError), { fatal: true });
      });
      const running = await daemon.startOrg('alpha', TASK_TEXT);
      await vi.waitFor(() => expect(model.seenPrompts.get('boss')?.length).toBe(1), WAIT);
      await daemon.deliver('alpha', 'boss', 'worker', 'prep', 'scan repo');
      await vi.waitFor(() => expect(model.startedTurns('worker')).toBe(1), WAIT);
      running.agents.get('boss')!.mailbox.push('queued operator note');
      g.open();
      await vi.waitFor(() => expect(isFullyStopped(daemon, 'alpha')).toBe(true), WAIT);
      const { rt, events, data } = stoppedState(root, running.run);
      const endLine = runEndLine({ name: 'alpha', run: running.run, wallMs: 500, final: rt, events });
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(rt.closedBy).toBe('boss-fatal');
      expect(model.finishedBeforeStop('worker')).toBe(0);
      expect(model.abortedTurns('worker')).toBe(1);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(data.openTasks).toEqual([]);
      expect(rt.checkpoint.roleState.boss.mailboxQueue).toContain('queued operator note');
      expect(rt.error).toContain(authError);
      expect(data.error).toContain(authError);
      expect(endLine).toContain(authError);
    },
  },
  {
    ending: 'breaker',
    failsToday: false,
    async run() {
      const { daemon, model, startSpy, boot, waitBoss } = setup(
        async function* ({ roleId, turn, tools, sessionId }) {
          if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
          else if (roleId === 'boss') yield* okTurn(sessionId, 'acknowledged');
          else yield errTurn(sessionId);
        },
        { runConfig: { circuit_breaker: { failure_threshold: 2 } } },
      );
      const running = await boot();
      await daemon.deliver('alpha', 'boss', 'worker', 'retry', 'try once more');
      const tripped = () => running.busEvents().some((e) => e.reason === 'circuit-breaker-tripped');
      await vi.waitFor(() => expect(tripped()).toBe(true), WAIT);
      await vi.waitFor(() => expect(running.agents.get('worker')?.status).not.toBe('running'), WAIT);
      const postTrip = await daemon.deliver('alpha', 'boss', 'worker', 'ping', 'still live?');
      await waitBoss('Worker "worker" crashed');
      const hit = model.seenPrompts.get('boss')?.find((m) => m.includes('Worker "worker" crashed'));
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(readRuntime(root).closedBy).toBeUndefined();
      expect(model.finishedBeforeStop('worker')).toBe(0);
      expect(model.erroredTurns('worker')).toBe(2);
      expect(running.runTask).toBe(TASK_TEXT);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(running.taskDag!.all().map((t) => `${t.id}:${t.status}`)).toEqual(['task-1:running']);
      expect(postTrip).toMatch(/ERROR: recipient "worker" crashed/);
      expect(peekInbox(root, 'alpha')).toEqual([]);
      expect(hit).toContain('2');
      expect(hit).toContain('error_during_execution');
    },
  },
  {
    ending: 'a boss that writes a context-limit phrase',
    failsToday: false,
    async run() {
      const workerGate = gate();
      const { daemon, model, startSpy, waitBoss } = setup(
        async function* ({ roleId, turn, tools, signal, sessionId }) {
          if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
          else if (roleId === 'boss')
            yield* okTurn(sessionId, 'Stay below the context window limit on each file.');
          else if (turn === 1) {
            await waitGateOrAbort(workerGate.wait, signal, release.signal);
            yield* okTurn(sessionId, 'patch built');
          } else yield* okTurn(sessionId, 'followup handled');
        },
      );
      const running = await daemon.startOrg('alpha', TASK_TEXT);
      await vi.waitFor(() => expect(model.startedTurns('worker')).toBe(1), WAIT);
      await daemon.deliver('alpha', 'boss', 'worker', 'followup', 'stay on target');
      await daemon.deliver('alpha', 'worker', 'boss', 'status', 'working on it');
      await waitBoss('working on it');
      await new Promise((r) => setTimeout(r, 80));
      const midQueue = daemon.getOrg('alpha')?.agents.get('worker')?.mailbox.serialize().queue ?? [];
      expect(midQueue.some((m) => m.includes('stay on target'))).toBe(true);
      workerGate.open();
      await vi.waitFor(() => expect(model.finishedBeforeStop('worker')).toBe(2), WAIT);
      const live = daemon.getOrg('alpha');
      const badReasons = new Set(['boss-context-limit', 'boss-restart']);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(readRuntime(root).closedBy).toBeUndefined();
      expect(model.abortedTurns('worker')).toBe(0);
      expect(live).toBe(running);
      expect(live?.runTask).toBe(TASK_TEXT);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(live?.taskDag?.all().map((t) => `${t.id}:${t.status}`)).toEqual(['task-1:running']);
      expect(running.busEvents().filter((e) => badReasons.has(e.reason ?? ''))).toEqual([]);
    },
  },
  {
    ending: 'boss crash',
    failsToday: true,
    pendingFix: 'carry task override, open tasks and queued mail across a boss auto-restart',
    async run() {
      let firstRun: RunningOrg | undefined;
      let crashing = false;
      const onFirstRun = () => !firstRun || activeDaemon?.getOrg('alpha')?.run === firstRun.run;
      const { daemon, model, startSpy, hasInInbox } = setup(
        async function* ({ roleId, turn, tools, signal, sessionId }) {
          if (roleId === 'boss' && onFirstRun() && turn === 1) yield* dispatchPatch(tools, sessionId);
          else if (roleId === 'boss' && onFirstRun()) {
            crashing = true;
            throw new Error('transient coordinator crash');
          } else if (roleId === 'boss') yield* okTurn(sessionId, 'recovered');
          else await waitAbort(signal, release.signal);
        },
        {
          beforeStream: (r) => {
            if (r === 'boss' && crashing && onFirstRun()) throw new Error('transient coordinator crash');
          },
        },
      );
      firstRun = await daemon.startOrg('alpha', TASK_TEXT);
      await vi.waitFor(() => expect(model.startedTurns('worker')).toBe(1), WAIT);
      await daemon.deliver('alpha', 'boss', 'worker', 'note', 'mail before boss crash');
      await daemon.deliver('alpha', 'worker', 'boss', 'ping', 'trigger crash');
      await vi.waitFor(() => {
        expect(daemon.getOrg('alpha')?.run).not.toBe(firstRun!.run);
        expect(model.bossGoals.length).toBeGreaterThanOrEqual(2);
      }, WAIT);
      const restarted = daemon.getOrg('alpha')!;
      const q = restarted.agents.get('worker')?.mailbox.serialize().queue ?? [];
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect(readRuntime(root).closedBy).toBeUndefined();
      expect(model.finishedBeforeStop('worker')).toBe(0);
      expect(model.abortedTurns('worker')).toBe(1);
      expect(restarted.runTask).toBe(TASK_TEXT);
      expect(model.bossGoals.at(-1)).toBe(TASK_TEXT);
      expect(restarted.taskDag?.all().map((t) => t.title)).toContain('write patch');
      expect(q.some((m) => m.includes('mail before boss crash')) || hasInInbox('mail before boss crash')).toBe(true);
      expect(firstRun.busEvents().some((e) => e.reason === 'boss-restart')).toBe(true);
    },
  },
  {
    ending: 'worker crash',
    failsToday: true,
    pendingFix: 'do not leave a crashed worker task running or strand queued mail silently',
    async run() {
      const g = gate();
      const { daemon, model, startSpy, boot, waitBoss, hasInInbox } = setup(
        async function* ({ roleId, turn, tools, sessionId }) {
          if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
          else if (roleId === 'boss') yield* okTurn(sessionId, 'handling crash');
          else {
            await g.wait;
            throw new Error('worker crashed hard');
          }
        },
      );
      const running = await boot();
      await daemon.deliver('alpha', 'boss', 'worker', 'followup', 'queued before worker crash');
      g.open();
      await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), WAIT);
      await waitBoss('Worker "worker" crashed');
      const notices = model.seenPrompts.get('boss') ?? [];
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(readRuntime(root).closedBy).toBeUndefined();
      expect(model.finishedBeforeStop('worker')).toBe(0);
      expect(model.erroredTurns('worker')).toBeGreaterThanOrEqual(1);
      expect(running.runTask).toBe(TASK_TEXT);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(running.taskDag!.get('task-1')?.status).not.toBe('running');
      expect(notices.some((m) => m.includes('worker crashed hard'))).toBe(true);
      expect(notices.some((m) => m.includes('queued before worker crash')) || hasInInbox('queued before worker crash')).toBe(true);
    },
  },
  {
    ending: 'resume',
    failsToday: true,
    pendingFix: 'persist and restore task override across checkpoint stop and resume',
    async run() {
      let phase: 'before-stop' | 'resumed' = 'before-stop';
      const { daemon, model, startSpy, boot } = setup(
        async function* ({ roleId, turn, tools, signal, sessionId }) {
          if (roleId === 'boss' && phase === 'before-stop' && turn === 1)
            yield* dispatchPatch(tools, sessionId);
          else if (roleId === 'worker' && phase === 'before-stop')
            await waitAbort(signal, release.signal);
          else yield* okTurn(sessionId, 'resumed ok');
        },
      );
      await boot();
      await daemon.deliver('alpha', 'boss', 'worker', 'followup', 'carry across resume');
      await daemon.stopOrg('alpha');
      expect(readRuntime(root).closedBy).toBeUndefined();
      expect(model.finishedBeforeStop('worker')).toBe(0);
      expect(model.abortedTurns('worker')).toBe(1);
      phase = 'resumed';
      const resumed = await daemon.resumeOrg('alpha');
      expect(resumed).not.toBeNull();
      const gotMail = () =>
        model.seenPrompts.get('worker')?.some((m) => m.includes('carry across resume'));
      await vi.waitFor(() => expect(gotMail()).toBe(true), WAIT);
      await vi.waitFor(() => expect(model.finishedBeforeStop('worker')).toBeGreaterThanOrEqual(1), WAIT);
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect(readRuntime(root).closedBy).toBeUndefined();
      expect(resumed!.runTask).toBe(TASK_TEXT);
      expect(model.bossGoals.at(-1)).toBe(TASK_TEXT);
      expect(resumed!.taskDag!.all().map((t) => t.id)).toEqual(['task-1']);
      expect(gotMail()).toBe(true);
      expect(resumed!.busEvents().some((e) => e.msg?.includes('org resumed from checkpoint'))).toBe(true);
    },
  },
  {
    ending: 'stuck respawn',
    failsToday: true,
    pendingFix: 'close a stuck slot so new mail and tasks are not accepted into a dead mailbox',
    async run() {
      const { daemon, model, startSpy, boot } = setup(
        async function* ({ roleId, turn, tools, sessionId }) {
          if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
          else if (roleId === 'worker') await waitReleaseOnly(release.signal);
        },
        {
          runConfig: {
            max_role_respawns: 2,
            respawn_drain_timeout_ms: 25,
            respawn_force_stop_timeout_ms: 25,
          },
        },
      );
      const running = await boot();
      await daemon.deliver('alpha', 'boss', 'worker', 'before', 'queued before stuck');
      const req = { roleId: 'worker', reason: 'wedged', briefing: 'take over' };
      const respawn = await daemon.respawnRole('alpha', 'boss', req);
      expect(respawn.success).toBe(false);
      expect(running.roleSlots.get('worker')?.phase).toBe('stuck');
      const postStuck = await daemon.deliver('alpha', 'boss', 'worker', 'after', 'after stuck');
      const t2 = JSON.parse(dagCreateTask(daemon, 'alpha', 'boss', 'second patch', 'worker', []));
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(readRuntime(root).closedBy).toBeUndefined();
      expect(model.startedTurns('worker')).toBe(1);
      expect(model.finishedBeforeStop('worker')).toBe(0);
      expect(running.runTask).toBe(TASK_TEXT);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(running.busEvents().some((e) => e.reason === 'role-respawn-failed')).toBe(true);
      expect(postStuck).not.toMatch(/^delivered to /);
      expect(running.taskDag!.get(t2.id)?.status).not.toBe('running');
    },
  },
];

describe('org lifecycle endings matrix', () => {
  for (const row of ENDINGS) {
    const label = row.pendingFix ? `${row.ending} (${row.pendingFix})` : row.ending;
    (row.failsToday ? it.fails : it)(label, () => row.run(), 15_000);
  }
});
