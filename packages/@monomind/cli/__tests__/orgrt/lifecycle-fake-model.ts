// packages/@monomind/cli/__tests__/orgrt/lifecycle-fake-model.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { peekInbox } from '../../src/orgrt/inbox.js';
import type { OrgToolDef } from '../../src/orgrt/org-tools.js';
import { readRunEvents } from '../../src/orgrt/reporting.js';
import { deliveredMessages } from './support/delivered.js';

export const DEFAULT_GOAL = 'default org goal';
export const TASK_TEXT = 'ship hotfix';
export const WAIT = { timeout: 5_000 };

export interface TurnCtx {
  roleId: string;
  turn: number;
  tools: Map<string, OrgToolDef>;
  signal?: AbortSignal;
  sessionId: string;
}

export type TurnHandler = (ctx: TurnCtx) => AsyncGenerator<AgentMessage, void, unknown>;
export type TurnOutcome = 'in-flight' | 'finished' | 'aborted' | 'errored';

export interface TurnRecord {
  roleId: string;
  turn: number;
  outcome: TurnOutcome;
  finishedBeforeStop: boolean;
}

export function okTurn(sessionId: string, text: string, costUsd?: number): AgentMessage[] {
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

export const errTurn = (sessionId: string): AgentMessage => ({
  type: 'result',
  session_id: sessionId,
  subtype: 'error_during_execution',
  is_error: true,
  input_tokens: 5,
  output_tokens: 0,
});

export async function* dispatchPatch(tools: Map<string, OrgToolDef>, sessionId: string) {
  await tools.get('org_task')!.handler({ title: 'write patch', assignee: 'worker' });
  yield* okTurn(sessionId, 'dispatched');
}

export function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

export function waitAbort(signal?: AbortSignal, release?: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(new Error('The operation was aborted'));
    if (signal?.aborted || release?.aborted) return fail();
    signal?.addEventListener('abort', fail, { once: true });
    release?.addEventListener('abort', fail, { once: true });
  });
}

export function waitGateOrAbort(
  wait: Promise<void>,
  signal?: AbortSignal,
  release?: AbortSignal,
): Promise<void> {
  return Promise.race([wait, waitAbort(signal, release)]);
}

export function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
  release?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer);
      reject(new Error('The operation was aborted'));
    };
    if (signal?.aborted || release?.aborted) return fail();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', fail);
      release?.removeEventListener('abort', fail);
      resolve();
    }, ms);
    signal?.addEventListener('abort', fail, { once: true });
    release?.addEventListener('abort', fail, { once: true });
  });
}

export const waitReleaseOnly = (s: AbortSignal): Promise<void> =>
  new Promise((r) => (s.aborted ? r() : s.addEventListener('abort', () => r(), { once: true })));

export function createFakeModel(
  onTurn: TurnHandler,
  releaseSignal: AbortSignal,
  opts: {
    beforeStream?: (roleId: string) => void;
    isOrgStopped?: () => boolean;
  } = {},
) {
  const seenPrompts = new Map<string, string[]>();
  const bossGoals: string[] = [];
  const turns: TurnRecord[] = [];
  let sessionSeq = 0;

  const runner: AgentRunner = {
    async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
      const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
      opts.beforeStream?.(roleId);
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
        const rec: TurnRecord = { roleId, turn, outcome: 'in-flight', finishedBeforeStop: false };
        turns.push(rec);
        try {
          for await (const msg of onTurn({ roleId, turn, tools, signal: args.signal, sessionId })) {
            if (!releaseSignal.aborted && msg.type === 'result') {
              const ok = msg.subtype === 'success' && !msg.is_error;
              rec.outcome = ok ? 'finished' : 'errored';
              rec.finishedBeforeStop = ok && !(opts.isOrgStopped?.() ?? false);
            }
            yield msg;
          }
        } catch (err) {
          if (!releaseSignal.aborted) {
            rec.outcome = args.signal?.aborted ? 'aborted' : 'errored';
          }
          throw err;
        }
      }
    },
  };

  const ofRole = (roleId: string) => turns.filter((t) => t.roleId === roleId);
  return {
    runner,
    seenPrompts,
    bossGoals,
    turns,
    startedTurns: (roleId: string) => ofRole(roleId).length,
    finishedBeforeStop: (roleId: string) =>
      ofRole(roleId).filter((t) => t.outcome === 'finished' && t.finishedBeforeStop).length,
    abortedTurns: (roleId: string) => ofRole(roleId).filter((t) => t.outcome === 'aborted').length,
    erroredTurns: (roleId: string) => ofRole(roleId).filter((t) => t.outcome === 'errored').length,
  };
}

export type FakeModel = ReturnType<typeof createFakeModel>;

export function writeOrgDef(
  dir: string,
  runConfig: Record<string, unknown> = {},
  workerExtra: Record<string, unknown> = {},
): void {
  const base = { budget_usd: 10, policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] } };
  const bossDuties = ['Write self-contained task briefs.'];
  const roles = [
    {
      id: 'boss',
      title: 'Boss',
      type: 'boss',
      reports_to: null,
      responsibilities: bossDuties,
      ...base,
    },
    { id: 'worker', title: 'Worker', type: 'specialist', reports_to: 'boss', ...base, ...workerExtra },
  ];
  mkdirSync(join(dir, '.monomind/orgs'), { recursive: true });
  const def = {
    name: 'alpha',
    goal: DEFAULT_GOAL,
    run_config: { idle_minutes: 0, ...runConfig },
    roles,
  };
  writeFileSync(join(dir, '.monomind/orgs/alpha.json'), JSON.stringify(def));
}

export const isFullyStopped = (d: OrgDaemon, name: string): boolean =>
  d.getOrg(name) === undefined && !d.stopping.has(name) && !d.restarting.has(name);

export function readRuntime(root: string): Record<string, any> {
  return JSON.parse(readFileSync(join(root, '.monomind/orgs/alpha/runtime.json'), 'utf8'));
}

export function stoppedState(root: string, runId: string) {
  const rt = readRuntime(root);
  const events = readRunEvents(root, 'alpha', runId);
  const data = (events.find((e) => e.reason === 'org-stopped')?.data ?? {}) as {
    openTasks?: any[];
    error?: string;
  };
  return { rt, events, data };
}

export function createHarness(
  root: string,
  releaseSignal: AbortSignal,
  onTurn: TurnHandler,
  opts: {
    runConfig?: Record<string, unknown>;
    workerExtra?: Record<string, unknown>;
    beforeStream?: (roleId: string) => void;
  } = {},
) {
  writeOrgDef(root, opts.runConfig, opts.workerExtra);
  let daemon!: OrgDaemon;
  const model = createFakeModel(onTurn, releaseSignal, {
    beforeStream: opts.beforeStream,
    isOrgStopped: () => (daemon ? isFullyStopped(daemon, 'alpha') : false),
  });
  daemon = new OrgDaemon(root, {
    runner: model.runner,
    forward: false,
    crossProcess: false,
    stopWaitMs: 60,
    crashBackoffsMs: [10, 10, 10],
    bossRestartBackoffMs: [20, 20],
  });
  const startSpy = vi.spyOn(daemon, 'startOrg');
  const boot = async () => {
    const running = await daemon.startOrg('alpha', TASK_TEXT);
    await vi.waitFor(() => expect(model.seenPrompts.get('worker')?.length).toBe(1), WAIT);
    return running;
  };
  const waitBoss = (sub: string) =>
    vi.waitFor(
      () => expect(model.seenPrompts.get('boss')?.some((p) => p.includes(sub))).toBe(true),
      WAIT,
    );
  const hasInInbox = (sub: string) => peekInbox(root, 'alpha').some((m) => m.body.includes(sub));
  return { daemon, model, startSpy, boot, waitBoss, hasInInbox };
}
