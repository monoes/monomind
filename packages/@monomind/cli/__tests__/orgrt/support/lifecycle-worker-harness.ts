// packages/@monomind/cli/__tests__/orgrt/support/lifecycle-worker-harness.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from '../../../src/__tests__/tmp-track.js';
import type {
  AgentMessage,
  AgentRunArgs,
  AgentRunner,
  CommandLifecycleState,
} from '../../../src/orgrt/agent-runner.js';
import { OrgDaemon } from '../../../src/orgrt/daemon.js';
import type { RunningOrg } from '../../../src/orgrt/daemon-types.js';
import { INTERRUPTED_SUBTYPE } from '../../../src/orgrt/runner-usage.js';
import { deliveredMessages } from './delivered.js';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const UNCERTAIN_LINE_RE = /may already have been handled[^\n]*check[^\n]*before acting/i;

export interface PulledBatch {
  uuid: string;
  parts: string[];
}

export const lifecycle = (
  session_id: string,
  command_uuid: string,
  state: CommandLifecycleState,
): AgentMessage => ({ type: 'command_lifecycle', session_id, command_uuid, state });

export const okResult = (session_id: string, tokens = 3): AgentMessage => ({
  type: 'result',
  session_id,
  subtype: 'success',
  input_tokens: tokens,
  output_tokens: tokens,
});

export const maxTurnsResult = (session_id: string): AgentMessage => ({
  type: 'result',
  session_id,
  subtype: 'error_max_turns',
  input_tokens: 2,
  output_tokens: 2,
});

export const execErrorResult = (session_id: string): AgentMessage => ({
  type: 'result',
  session_id,
  subtype: 'error_during_execution',
  is_error: true,
  text: 'Transient tool execution failure',
  input_tokens: 2,
  output_tokens: 2,
});

export const interruptedResult = (session_id: string): AgentMessage => ({
  type: 'result',
  session_id,
  subtype: INTERRUPTED_SUBTYPE,
  is_error: true,
  input_tokens: 1,
  output_tokens: 1,
});

export const overflowResult = (session_id: string): AgentMessage => ({
  type: 'result',
  session_id,
  subtype: 'success',
  is_error: true,
  text: 'Prompt is too long',
  input_tokens: 0,
  output_tokens: 0,
});

export const countOccurrences = (haystack: string, needle: string): number =>
  haystack.split(needle).length - 1;

export async function pullBatch(
  it: AsyncIterator<unknown>,
  log: string[],
  uuids: string[] = [],
): Promise<PulledBatch | undefined> {
  const next = await it.next();
  if (next.done) return undefined;
  const raw = next.value as { uuid?: string; message: { content: string } };
  const parts = deliveredMessages(raw.message.content);
  log.push(...parts);
  const uuid = raw.uuid ?? '';
  uuids.push(uuid);
  return { uuid, parts };
}

export function createLifecycleOrgRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const base = { budget_usd: 5, policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] } };
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/alpha.json'),
    JSON.stringify({
      name: 'alpha',
      goal: 'test command_lifecycle batch settlement',
      run_config: { idle_minutes: 0, circuit_breaker: { failure_threshold: 5 } },
      roles: [
        {
          id: 'boss',
          title: 'Boss',
          type: 'boss',
          reports_to: null,
          responsibilities: ['Write self-contained task briefs.'],
          ...base,
        },
        { id: 'worker', title: 'Worker', type: 'specialist', reports_to: 'boss', ...base },
      ],
    }),
  );
  return root;
}

export function defaultFreshProc(sessionId = 'sw-2') {
  return async function* (
    it: AsyncIterator<unknown>,
    log: string[],
    uuids: string[],
  ): AsyncGenerator<AgentMessage, void, unknown> {
    while (true) {
      const b = await pullBatch(it, log, uuids);
      if (!b) return;
      if (b.uuid) {
        yield lifecycle(sessionId, b.uuid, 'queued');
        yield lifecycle(sessionId, b.uuid, 'started');
      }
      yield { type: 'assistant', session_id: sessionId, text: 'handled fresh' };
      yield okResult(sessionId, 3);
      if (b.uuid) yield lifecycle(sessionId, b.uuid, 'completed');
    }
  };
}

export async function startLifecycleWorker(
  root: string,
  onProc: (
    proc: number,
    it: AsyncIterator<unknown>,
    log: string[],
    uuids: string[],
  ) => AsyncGenerator<AgentMessage, void, unknown>,
): Promise<{
  daemon: OrgDaemon;
  running: RunningOrg;
  workerPrompts: string[][];
  workerUuids: string[][];
  workerResumes: Array<string | undefined>;
}> {
  const workerPrompts: string[][] = [];
  const workerUuids: string[][] = [];
  const workerResumes: Array<string | undefined> = [];
  let workerProc = 0;
  const runner: AgentRunner = {
    async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
      const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
      if (roleId === 'boss') {
        for await (const _raw of args.prompt) {
          yield { type: 'assistant', session_id: 'sb', text: 'ok' };
          yield okResult('sb', 1);
        }
        return;
      }
      const proc = ++workerProc;
      const log: string[] = [];
      const uuids: string[] = [];
      workerPrompts.push(log);
      workerUuids.push(uuids);
      workerResumes.push(args.resume);
      yield* onProc(proc, args.prompt[Symbol.asyncIterator](), log, uuids);
    },
  };
  const daemon = new OrgDaemon(root, {
    runner,
    forward: false,
    crossProcess: false,
    stopWaitMs: 50,
    crashBackoffsMs: [10, 10, 10],
  });
  return {
    daemon,
    running: await daemon.startOrg('alpha'),
    workerPrompts,
    workerUuids,
    workerResumes,
  };
}
