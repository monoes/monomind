// packages/@monomind/cli/__tests__/orgrt/context-limit-recovery.test.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { dagCompleteTask, dagCreateTask } from '../../src/orgrt/decisions.js';
import { deliveredMessages } from './support/delivered.js';

let root: string;
let daemon: OrgDaemon | undefined;

function writeOrg(
  runConfig: Record<string, unknown> = {},
  workerExtra: Record<string, unknown> = {},
): void {
  const base = { budget_usd: 5, policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] } };
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/alpha.json'),
    JSON.stringify({
      name: 'alpha',
      goal: 'test context limit recovery',
      run_config: { idle_minutes: 0, ...runConfig },
      roles: [
        {
          id: 'boss',
          title: 'Boss',
          type: 'boss',
          reports_to: null,
          responsibilities: ['Write self-contained task briefs.'],
          ...base,
        },
        {
          id: 'worker',
          title: 'Worker',
          type: 'specialist',
          reports_to: 'boss',
          ...base,
          ...workerExtra,
        },
      ],
    }),
  );
}

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-ctx-recovery-'));
  writeOrg();
});

afterEach(async () => {
  await daemon?.stopAll().catch(() => {});
  daemon = undefined;
  vi.unstubAllEnvs();
});

describe('context-limit fresh-session assignment recovery and loop guard', () => {
  it('re-sends open task text, unfinished messages, and a context-limit note without re-sending finished work', async () => {
    const workerProcessPrompts: string[][] = [];
    let workerTurn = 0;
    let releaseTurn2!: () => void;
    const turn2Gate = new Promise<void>((r) => {
      releaseTurn2 = r;
    });

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        const procLog: string[] = [];
        if (roleId === 'worker') workerProcessPrompts.push(procLog);
        for await (const raw of args.prompt) {
          const content = raw.message.content;
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sess-boss', text: 'ok' };
            yield { type: 'result', session_id: 'sess-boss', subtype: 'success', input_tokens: 2, output_tokens: 2 };
            continue;
          }
          procLog.push(...deliveredMessages(content));
          const turn = ++workerTurn;
          if (turn === 1) {
            yield { type: 'assistant', session_id: 'sess-w1', text: 'finished setup' };
            yield { type: 'result', session_id: 'sess-w1', subtype: 'success', input_tokens: 5, output_tokens: 5 };
          } else if (turn === 2) {
            await turn2Gate;
            yield { type: 'assistant', session_id: 'sess-w1', text: 'started module X' };
            yield { type: 'result', session_id: 'sess-w1', subtype: 'success', input_tokens: 8, output_tokens: 8 };
          } else if (turn === 3) {
            yield {
              type: 'result',
              session_id: 'sess-w1',
              subtype: 'success',
              is_error: true,
              text: 'Prompt is too long',
              input_tokens: 0,
              output_tokens: 0,
            };
          } else {
            yield { type: 'assistant', session_id: 'sess-w2', text: 'completed module X with test' };
            yield { type: 'result', session_id: 'sess-w2', subtype: 'success', input_tokens: 4, output_tokens: 4 };
          }
        }
      },
    };

    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [15, 15, 15],
    });
    const running = await daemon.startOrg('alpha');

    // 1. Finished work: task-1 + finished mail
    const t1 = JSON.parse(
      dagCreateTask(daemon, 'alpha', 'boss', 'scaffold obsolete helper', 'worker', [], undefined, 'old brief'),
    );
    await daemon.deliver('alpha', 'boss', 'worker', 'early-note', 'finished early message');
    await vi.waitFor(() => expect(workerTurn).toBe(1), { timeout: 5_000 });
    dagCompleteTask(daemon, 'alpha', 'worker', t1.id, 'done');

    // 2. Open assignment: task-2 ("build module X" + brief)
    dagCreateTask(
      daemon,
      'alpha',
      'boss',
      'build module X',
      'worker',
      [],
      undefined,
      'export parseWidget() from src/widget.ts',
    );
    await vi.waitFor(() => expect(workerTurn).toBe(2), { timeout: 5_000 });

    // 3. Queue follow-up + extra message while turn 2 is still running (so no turn-end nudge fires)
    await daemon.deliver('alpha', 'boss', 'worker', 'followup', 'also add a test');
    running.agents.get('worker')!.mailbox.push('[message from boss] subject: extra\n\ncover edge cases too');
    releaseTurn2();

    await vi.waitFor(
      () => expect(running.agents.get('worker')?.sessionId).toBe('sess-w2'),
      { timeout: 5_000 },
    );

    expect(workerProcessPrompts.length).toBe(2);
    const freshJoined = workerProcessPrompts[1].join('\n\n');
    // Open task text + brief re-sent
    expect(freshJoined).toContain('build module X');
    expect(freshJoined).toContain('export parseWidget() from src/widget.ts');
    // Unfinished messages re-sent
    expect(freshJoined).toContain('also add a test');
    expect(freshJoined).toContain('cover edge cases too');
    // Short note that the earlier session was too long
    expect(freshJoined).toMatch(/earlier session.*(?:too long|context)/i);
    // Finished work NOT re-sent
    expect(freshJoined).not.toContain('scaffold obsolete helper');
    expect(freshJoined).not.toContain('old brief');
    expect(freshJoined).not.toContain('finished early message');
  });

  it('crashes the role with a clear reason after a second context overflow in a row without progress', async () => {
    let workerAttempts = 0;
    const bossNotices: string[] = [];

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        for await (const raw of args.prompt) {
          if (roleId === 'boss') {
            bossNotices.push(...deliveredMessages(raw.message.content));
            yield { type: 'assistant', session_id: 'sess-boss', text: 'ok' };
            yield { type: 'result', session_id: 'sess-boss', subtype: 'success', input_tokens: 2, output_tokens: 2 };
            continue;
          }
          workerAttempts++;
          yield {
            type: 'result',
            session_id: `sess-overflow-${workerAttempts}`,
            subtype: 'success',
            is_error: true,
            text: 'Prompt is too long',
            input_tokens: 0,
            output_tokens: 0,
          };
        }
      },
    };

    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [15, 15, 15, 15],
    });
    const running = await daemon.startOrg('alpha');
    await daemon.deliver('alpha', 'boss', 'worker', 'huge', 'oversized single message');

    await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), {
      timeout: 5_000,
    });
    // Must stop right after the 2nd consecutive overflow without burning all 4 crashBackoffsMs retries
    expect(workerAttempts).toBe(2);
    expect(running.agents.get('worker')?.error).toMatch(/twice in a row|without progress/i);
    await vi.waitFor(
      () => expect(bossNotices.some((m) => m.includes('Worker "worker" crashed'))).toBe(true),
      { timeout: 5_000 },
    );
  });

  it('drops the oversized session from the session ledger for task-scoped roles too', async () => {
    writeOrg({ session_idle_exit_ms: 20 }, { session_scope: 'task' });
    const seenResumes: (string | undefined)[] = [];
    let workerCalls = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        if (roleId === 'worker') seenResumes.push(args.resume);
        for await (const _raw of args.prompt) {
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sess-boss', text: 'ok' };
            yield { type: 'result', session_id: 'sess-boss', subtype: 'success', input_tokens: 2, output_tokens: 2 };
            continue;
          }
          const call = ++workerCalls;
          if (call === 1) {
            yield { type: 'assistant', session_id: 'sess-task-big', text: 'first task step' };
            yield { type: 'result', session_id: 'sess-task-big', subtype: 'success', input_tokens: 10, output_tokens: 10 };
          } else if (call === 2 || args.resume === 'sess-task-big') {
            // Assistant text emitted before the context-limit error result
            yield { type: 'assistant', session_id: 'sess-task-big', text: 'trying resumed big session' };
            yield {
              type: 'result',
              session_id: 'sess-task-big',
              subtype: 'success',
              is_error: true,
              text: 'Prompt is too long',
              input_tokens: 0,
              output_tokens: 0,
            };
          } else {
            yield { type: 'assistant', session_id: 'sess-task-fresh', text: 'recovered task in fresh session' };
            yield { type: 'result', session_id: 'sess-task-fresh', subtype: 'success', input_tokens: 4, output_tokens: 4 };
          }
        }
      },
    };

    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [15, 15, 15],
    });
    const running = await daemon.startOrg('alpha');
    const t = JSON.parse(
      dagCreateTask(daemon, 'alpha', 'boss', 'build task-scoped module', 'worker', [], undefined, 'task brief'),
    );
    // Wait for turn 1 to succeed and idle-exit (recording sess-task-big in the ledger)
    await vi.waitFor(
      () =>
        expect(
          running.busEvents().some((e) => e.from === 'worker' && e.reason === 'session-cycled'),
        ).toBe(true),
      { timeout: 5_000 },
    );

    // Send a second message for the same task: resumes sess-task-big once, overflows, then MUST start fresh
    await daemon.deliver('alpha', 'boss', 'worker', `[task:${t.id}] followup`, 'add tests');
    await vi.waitFor(
      () => {
        expect(running.agents.get('worker')?.sessionId).toBe('sess-task-fresh');
        const cycled = running
          .busEvents()
          .filter((e) => e.from === 'worker' && e.reason === 'session-cycled');
        expect(cycled.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 5_000 },
    );

    expect(seenResumes).toEqual([undefined, 'sess-task-big', undefined]);
    expect(running.agents.get('worker')?.status).toBe('running');
    const runs = running.sessionLedger?.runs().filter((r) => r.role === 'worker') ?? [];
    expect(runs.at(-1)?.sessionIdBefore).toBeUndefined();
    expect(runs.at(-1)?.sessionIdAfter).toBe('sess-task-fresh');
  });
});
