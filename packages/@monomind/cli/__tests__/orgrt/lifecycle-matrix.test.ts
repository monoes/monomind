// packages/@monomind/cli/__tests__/orgrt/lifecycle-matrix.test.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { classifyRunEnd, runEndLine } from '../../src/commands/org-run-end.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgDaemon, type RunningOrg } from '../../src/orgrt/daemon.js';
import { dagCreateTask } from '../../src/orgrt/decisions.js';
import { peekInbox } from '../../src/orgrt/inbox.js';
import type { OrgToolDef } from '../../src/orgrt/org-tools.js';
import { readRunEvents, summarizeRun } from '../../src/orgrt/reporting.js';
import { deliveredMessages } from './support/delivered.js';

const DEFAULT_GOAL = 'default org goal';
const TASK_TEXT = 'ship hotfix';
const WAIT = { timeout: 5_000 };

interface TurnCtx {
  roleId: string;
  turn: number;
  tools: Map<string, OrgToolDef>;
  signal?: AbortSignal;
  sessionId: string;
}

type TurnHandler = (ctx: TurnCtx) => AsyncGenerator<AgentMessage, void, unknown>;

function okTurn(sessionId: string, text: string, costUsd?: number): AgentMessage[] {
  const cost = costUsd !== undefined ? { cost_usd: costUsd } : {};
  return [
    { type: 'assistant', session_id: sessionId, text },
    {
      type: 'result',
      session_id: sessionId,
      subtype: 'success',
      input_tokens: 5,
      output_tokens: 5,
      ...cost,
    },
  ];
}

const errTurn = (sessionId: string): AgentMessage => ({
  type: 'result',
  session_id: sessionId,
  subtype: 'error_during_execution',
  is_error: true,
  input_tokens: 5,
  output_tokens: 0,
});

async function* dispatchPatch(tools: Map<string, OrgToolDef>, sessionId: string) {
  await tools.get('org_task')!.handler({ title: 'write patch', assignee: 'worker' });
  yield* okTurn(sessionId, 'dispatched');
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

function createFakeModel(
  onTurn: TurnHandler,
  releaseSignal: AbortSignal,
  beforeStream?: (roleId: string) => void,
) {
  const seenPrompts = new Map<string, string[]>();
  const bossGoals: string[] = [];
  let sessionSeq = 0;

  const runner: AgentRunner = {
    async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
      const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
      beforeStream?.(roleId);
      const sessionId = args.resume ?? `sess-${roleId}-${++sessionSeq}`;
      const tools = new Map(args.tools.map((t) => [t.name, t]));
      let turn = 0;
      for await (const raw of args.prompt) {
        if (releaseSignal.aborted) return;
        turn++;
        const parts = deliveredMessages(raw.message.content);
        seenPrompts.set(roleId, [...(seenPrompts.get(roleId) ?? []), ...parts]);
        for (const p of roleId === 'boss' ? parts : []) {
          const g = /^Goal:\s*(.+)$/m.exec(p)?.[1];
          if (g) bossGoals.push(g.trim());
        }
        yield* onTurn({ roleId, turn, tools, signal: args.signal, sessionId });
      }
    },
  };
  return { runner, seenPrompts, bossGoals };
}

function waitAbort(signal?: AbortSignal, release?: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(new Error('The operation was aborted'));
    if (signal?.aborted || release?.aborted) return fail();
    signal?.addEventListener('abort', fail, { once: true });
    release?.addEventListener('abort', fail, { once: true });
  });
}

const waitReleaseOnly = (s: AbortSignal): Promise<void> =>
  new Promise((r) => (s.aborted ? r() : s.addEventListener('abort', () => r(), { once: true })));

function writeOrgDef(
  dir: string,
  runConfig: Record<string, unknown> = {},
  workerExtra: Record<string, unknown> = {},
): void {
  const base = { budget_usd: 10, policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] } };
  const bossDuties = ['Write self-contained task briefs.'];
  const roles = [
    { id: 'boss', title: 'Boss', type: 'boss', reports_to: null, responsibilities: bossDuties, ...base },
    { id: 'worker', title: 'Worker', type: 'specialist', reports_to: 'boss', ...base, ...workerExtra },
  ];
  mkdirSync(join(dir, '.monomind/orgs'), { recursive: true });
  const def = { name: 'alpha', goal: DEFAULT_GOAL, run_config: { idle_minutes: 0, ...runConfig }, roles };
  writeFileSync(join(dir, '.monomind/orgs/alpha.json'), JSON.stringify(def));
}

const isFullyStopped = (d: OrgDaemon, name: string): boolean =>
  d.getOrg(name) === undefined && !d.stopping.has(name) && !d.restarting.has(name);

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

function setup(
  onTurn: TurnHandler,
  opts: {
    runConfig?: Record<string, unknown>;
    workerExtra?: Record<string, unknown>;
    beforeStream?: (roleId: string) => void;
  } = {},
) {
  writeOrgDef(root, opts.runConfig, opts.workerExtra);
  const model = createFakeModel(onTurn, release.signal, opts.beforeStream);
  activeDaemon = new OrgDaemon(root, {
    runner: model.runner,
    forward: false,
    crossProcess: false,
    stopWaitMs: 60,
    crashBackoffsMs: [10, 10, 10],
    bossRestartBackoffMs: [20, 20],
  });
  const boot = async () => {
    const running = await activeDaemon!.startOrg('alpha', TASK_TEXT);
    await vi.waitFor(() => expect(model.seenPrompts.get('worker')?.length).toBe(1), WAIT);
    return running;
  };
  return { daemon: activeDaemon, model, boot };
}

const waitBoss = (m: ReturnType<typeof createFakeModel>, sub: string) =>
  vi.waitFor(() => expect(m.seenPrompts.get('boss')?.some((p) => p.includes(sub))).toBe(true), WAIT);

const hasInInbox = (sub: string) => peekInbox(root, 'alpha').some((m) => m.body.includes(sub));

function stoppedState(runId: string) {
  const rt = JSON.parse(readFileSync(join(root, '.monomind/orgs/alpha/runtime.json'), 'utf8'));
  const events = readRunEvents(root, 'alpha', runId);
  const data = (events.find((e) => e.reason === 'org-stopped')?.data ?? {}) as {
    openTasks?: any[];
    error?: string;
  };
  return { rt, events, data };
}

const ENDINGS: MatrixRow[] = [
  {
    ending: 'org_complete',
    failsToday: false,
    async run() {
      const { daemon, model } = setup(async function* ({ roleId, turn, tools, sessionId }) {
        if (roleId === 'boss' && turn === 1) {
          await tools.get('org_send')!.handler({ to: 'worker', subject: 'spec', message: 'do it' });
          yield* dispatchPatch(tools, sessionId);
        } else if (roleId === 'worker' && turn === 1) {
          await tools.get('org_task_done')!.handler({ taskId: 'task-1', result: 'patch ready' });
          await tools.get('org_send')!.handler({ to: 'boss', subject: 'done', message: 'ready' });
          yield* okTurn(sessionId, 'completed');
        } else if (roleId === 'boss' && turn === 2) {
          await tools.get('org_complete')!.handler({ outcome: 'achieved', summary: 'shipped' });
          yield* okTurn(sessionId, 'closing');
        }
      });
      const running = await daemon.startOrg('alpha', TASK_TEXT);
      await vi.waitFor(() => expect(isFullyStopped(daemon, 'alpha')).toBe(true), WAIT);
      const { rt, events, data } = stoppedState(running.run);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(data.openTasks).toEqual([]);
      expect(peekInbox(root, 'alpha')).toEqual([]);
      expect(rt.checkpoint.roleState.worker.mailboxQueue).toEqual([]);
      expect(rt.closedBy).toBe('org-complete');
      expect(summarizeRun(events).outcome?.status).toBe('achieved');
    },
  },
  {
    ending: 'manual stop',
    failsToday: false,
    async run() {
      const { daemon, model, boot } = setup(async function* ({ roleId, turn, tools, signal, sessionId }) {
        if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
        else if (roleId === 'worker') await waitAbort(signal, release.signal);
      });
      const running = await boot();
      await daemon.deliver('alpha', 'boss', 'worker', 'followup', 'extra constraint');
      await daemon.stopOrg('alpha');
      const { rt, events, data } = stoppedState(running.run);
      const queue: string[] = rt.checkpoint.roleState.worker.mailboxQueue;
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
      const { daemon, model } = setup(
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
      await waitBoss(model, '[budget] "worker" was closed');
      const states = running.taskDag!.all().map((t) => `${t.id}:${t.status}:${!!t.heldForAssignee}`);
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
    failsToday: true,
    pendingFix: 'stop once as boss-fatal and surface the provider error',
    async run() {
      const authError = 'Authentication failed: invalid credentials, run login';
      const g = gate();
      const { daemon, model } = setup(async function* ({ roleId }) {
        if (roleId !== 'boss') return;
        await g.wait;
        throw Object.assign(new Error(authError), { fatal: true });
      });
      const startSpy = vi.spyOn(daemon, 'startOrg');
      const running = await daemon.startOrg('alpha', TASK_TEXT);
      await vi.waitFor(() => expect(model.seenPrompts.get('boss')?.length).toBe(1), WAIT);
      running.agents.get('boss')!.mailbox.push('queued operator note');
      g.open();
      await vi.waitFor(() => expect(isFullyStopped(daemon, 'alpha')).toBe(true), WAIT);
      const { rt, events, data } = stoppedState(running.run);
      const endLine = runEndLine({ name: 'alpha', run: running.run, wallMs: 500, final: rt, events });
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(data.openTasks).toEqual([]);
      expect(rt.checkpoint.roleState.boss.mailboxQueue).toContain('queued operator note');
      expect(rt.closedBy).toBe('boss-fatal');
      expect(rt.error).toContain(authError);
      expect(data.error).toContain(authError);
      expect(endLine).toContain(authError);
    },
  },
  {
    ending: 'breaker',
    failsToday: true,
    pendingFix: 'crash the tripped role and notify the coordinator with role and failure reason',
    async run() {
      const { daemon, model, boot } = setup(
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
      expect(running.runTask).toBe(TASK_TEXT);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(running.taskDag!.all().map((t) => `${t.id}:${t.status}`)).toEqual(['task-1:running']);
      expect(postTrip).toMatch(/ERROR: recipient "worker" crashed/);
      expect(peekInbox(root, 'alpha')).toEqual([]);
      await waitBoss(model, 'Worker "worker" crashed');
      const hit = model.seenPrompts.get('boss')?.find((m) => m.includes('Worker "worker" crashed'));
      expect(hit).toContain('2');
      expect(hit).toContain('error_during_execution');
    },
  },
  {
    ending: 'a boss that writes a context-limit phrase',
    failsToday: true,
    pendingFix: 'ignore context-limit phrases in successful assistant text',
    async run() {
      const { daemon, model } = setup(async function* ({ roleId, turn, tools, signal, sessionId }) {
        if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
        else if (roleId === 'boss')
          yield* okTurn(sessionId, 'Stay below the context window limit on each file.');
        else await waitAbort(signal, release.signal);
      });
      const startSpy = vi.spyOn(daemon, 'startOrg');
      const running = await daemon.startOrg('alpha', TASK_TEXT);
      await vi.waitFor(() => expect(model.seenPrompts.get('worker')?.length).toBe(1), WAIT);
      await daemon.deliver('alpha', 'boss', 'worker', 'followup', 'stay on target');
      await daemon.deliver('alpha', 'worker', 'boss', 'status', 'working on it');
      await waitBoss(model, 'working on it');
      await new Promise((r) => setTimeout(r, 80));
      const live = daemon.getOrg('alpha');
      const workerQueue = live?.agents.get('worker')?.mailbox.serialize().queue ?? [];
      const badReasons = new Set(['boss-context-limit', 'boss-restart']);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(live).toBe(running);
      expect(live?.runTask).toBe(TASK_TEXT);
      expect(model.bossGoals).toEqual([TASK_TEXT]);
      expect(live?.taskDag?.all().map((t) => `${t.id}:${t.status}`)).toEqual(['task-1:running']);
      expect(workerQueue.some((m) => m.includes('stay on target'))).toBe(true);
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
      const { daemon, model } = setup(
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
      await vi.waitFor(() => expect(model.seenPrompts.get('worker')?.length).toBe(1), WAIT);
      await daemon.deliver('alpha', 'boss', 'worker', 'note', 'mail before boss crash');
      await daemon.deliver('alpha', 'worker', 'boss', 'ping', 'trigger crash');
      await vi.waitFor(() => {
        expect(daemon.getOrg('alpha')?.run).not.toBe(firstRun!.run);
        expect(model.bossGoals.length).toBeGreaterThanOrEqual(2);
      }, WAIT);
      const restarted = daemon.getOrg('alpha')!;
      const q = restarted.agents.get('worker')?.mailbox.serialize().queue ?? [];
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
      const { daemon, model, boot } = setup(async function* ({ roleId, turn, tools, sessionId }) {
        if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
        else if (roleId === 'boss') yield* okTurn(sessionId, 'handling crash');
        else {
          await g.wait;
          throw new Error('worker crashed hard');
        }
      });
      const running = await boot();
      await daemon.deliver('alpha', 'boss', 'worker', 'followup', 'queued before worker crash');
      g.open();
      await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), WAIT);
      await waitBoss(model, 'Worker "worker" crashed');
      const notices = model.seenPrompts.get('boss') ?? [];
      expect(running.runTask).toBe(TASK_TEXT);
      expect(notices.some((m) => m.includes('worker crashed hard'))).toBe(true);
      expect(running.taskDag!.get('task-1')?.status).not.toBe('running');
      expect(notices.some((m) => m.includes('queued before worker crash')) || hasInInbox('queued before worker crash')).toBe(true);
    },
  },
  {
    ending: 'resume',
    failsToday: true,
    pendingFix: 'persist and restore task override across checkpoint stop and resume',
    async run() {
      let phase: 'before-stop' | 'resumed' = 'before-stop';
      const { daemon, model, boot } = setup(async function* ({ roleId, turn, tools, signal, sessionId }) {
        if (roleId === 'boss' && phase === 'before-stop' && turn === 1)
          yield* dispatchPatch(tools, sessionId);
        else if (roleId === 'worker' && phase === 'before-stop')
          await waitAbort(signal, release.signal);
        else yield* okTurn(sessionId, 'resumed ok');
      });
      await boot();
      await daemon.deliver('alpha', 'boss', 'worker', 'followup', 'carry across resume');
      await daemon.stopOrg('alpha');
      phase = 'resumed';
      const resumed = await daemon.resumeOrg('alpha');
      expect(resumed).not.toBeNull();
      const gotMail = () =>
        model.seenPrompts.get('worker')?.some((m) => m.includes('carry across resume'));
      await vi.waitFor(() => expect(gotMail()).toBe(true), WAIT);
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
      const { daemon, boot } = setup(
        async function* ({ roleId, turn, tools, sessionId }) {
          if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
          else if (roleId === 'worker') await waitReleaseOnly(release.signal);
        },
        { runConfig: { max_role_respawns: 2, respawn_drain_timeout_ms: 25, respawn_force_stop_timeout_ms: 25 } },
      );
      const running = await boot();
      await daemon.deliver('alpha', 'boss', 'worker', 'before', 'queued before stuck');
      const req = { roleId: 'worker', reason: 'wedged', briefing: 'take over' };
      const respawn = await daemon.respawnRole('alpha', 'boss', req);
      expect(respawn.success).toBe(false);
      expect(running.roleSlots.get('worker')?.phase).toBe('stuck');
      const postStuck = await daemon.deliver('alpha', 'boss', 'worker', 'after', 'after stuck');
      const t2 = JSON.parse(dagCreateTask(daemon, 'alpha', 'boss', 'second patch', 'worker', []));
      expect(running.runTask).toBe(TASK_TEXT);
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
