// packages/@monomind/cli/__tests__/orgrt/context-limit-settled-batches.test.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { CONTEXT_LIMIT_NOTE_PREFIX } from '../../src/orgrt/context-limit.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { dagCreateTask } from '../../src/orgrt/decisions.js';
import { deliveredMessages } from './support/delivered.js';

let root: string;
let daemon: OrgDaemon | undefined;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-ctx-settled-'));
  const base = { budget_usd: 5, policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] } };
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/alpha.json'),
    JSON.stringify({
      name: 'alpha',
      goal: 'test context-limit settled batches',
      run_config: { idle_minutes: 0 },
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
});

afterEach(async () => {
  await daemon?.stopAll().catch(() => {});
  daemon = undefined;
  vi.unstubAllEnvs();
});

describe('context-limit batch settlement around turn results', () => {
  it('settles two prompts answered by one successful result and re-sends only what arrived after', async () => {
    const workerProcessPrompts: string[][] = [];
    let workerProc = 0;
    let promptAPulled!: () => void;
    const gateA = new Promise<void>((r) => {
      promptAPulled = r;
    });

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        if (roleId === 'boss') {
          for await (const _raw of args.prompt) {
            yield { type: 'assistant', session_id: 'sb', text: 'ok' };
            yield { type: 'result', session_id: 'sb', subtype: 'success', input_tokens: 1, output_tokens: 1 };
          }
          return;
        }
        const proc = ++workerProc;
        const log: string[] = [];
        workerProcessPrompts.push(log);
        const it = args.prompt[Symbol.asyncIterator]();

        if (proc === 1) {
          // Pull prompt A, then pull prompt B mid-turn before emitting one result
          const a = await it.next();
          if (a.done) return;
          log.push(...deliveredMessages((a.value as any).message.content));
          yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };
          promptAPulled();

          const b = await it.next();
          if (b.done) return;
          log.push(...deliveredMessages((b.value as any).message.content));
          yield { type: 'assistant', session_id: 'sw-1', text: 'folded B and finished both' };
          yield { type: 'result', session_id: 'sw-1', subtype: 'success', input_tokens: 5, output_tokens: 5 };

          // Now pull prompt C and overflow
          const c = await it.next();
          if (c.done) return;
          log.push(...deliveredMessages((c.value as any).message.content));
          yield {
            type: 'result',
            session_id: 'sw-1',
            subtype: 'success',
            is_error: true,
            text: 'Prompt is too long',
            input_tokens: 0,
            output_tokens: 0,
          };
          return;
        }

        for await (const raw of { [Symbol.asyncIterator]: () => it }) {
          log.push(...deliveredMessages((raw as any).message.content));
          yield { type: 'assistant', session_id: 'sw-2', text: 'handled C fresh' };
          yield { type: 'result', session_id: 'sw-2', subtype: 'success', input_tokens: 3, output_tokens: 3 };
        }
      },
    };

    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');

    await daemon.deliver('alpha', 'boss', 'worker', 'msg-a', 'payload-A-settled');
    await gateA;
    await daemon.deliver('alpha', 'boss', 'worker', 'msg-b', 'payload-B-folded');
    await vi.waitFor(
      () =>
        expect(
          running.busEvents().some((e) => e.from === 'worker' && e.msg?.includes('folded B')),
        ).toBe(true),
      { timeout: 3_000 },
    );

    await daemon.deliver('alpha', 'boss', 'worker', 'msg-c', 'payload-C-overflowed');
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });

    const freshJoined = workerProcessPrompts[1].join('\n\n');
    expect(freshJoined).toContain(CONTEXT_LIMIT_NOTE_PREFIX);
    expect(freshJoined).toContain('payload-C-overflowed');
    expect(freshJoined).not.toContain('payload-A-settled');
    expect(freshJoined).not.toContain('payload-B-folded');
  });

  it('re-sends every prompt pulled after the last successful result before an overflow', async () => {
    const workerProcessPrompts: string[][] = [];
    let workerProc = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        if (roleId === 'boss') {
          for await (const _raw of args.prompt) {
            yield { type: 'assistant', session_id: 'sb', text: 'ok' };
            yield { type: 'result', session_id: 'sb', subtype: 'success', input_tokens: 1, output_tokens: 1 };
          }
          return;
        }
        const proc = ++workerProc;
        const log: string[] = [];
        workerProcessPrompts.push(log);
        const it = args.prompt[Symbol.asyncIterator]();

        if (proc === 1) {
          // Turn 1: prompt A pulled and settled by a successful result
          const a = await it.next();
          if (a.done) return;
          log.push(...deliveredMessages((a.value as any).message.content));
          yield { type: 'assistant', session_id: 'sw-1', text: 'done A' };
          yield { type: 'result', session_id: 'sw-1', subtype: 'success', input_tokens: 4, output_tokens: 4 };

          // After the result: prompt B pulled, then prompt C pulled (read-ahead), then overflow!
          const b = await it.next();
          if (b.done) return;
          log.push(...deliveredMessages((b.value as any).message.content));
          const c = await it.next();
          if (c.done) return;
          log.push(...deliveredMessages((c.value as any).message.content));
          yield {
            type: 'result',
            session_id: 'sw-1',
            subtype: 'success',
            is_error: true,
            text: 'Prompt is too long',
            input_tokens: 0,
            output_tokens: 0,
          };
          return;
        }

        for await (const raw of { [Symbol.asyncIterator]: () => it }) {
          log.push(...deliveredMessages((raw as any).message.content));
          yield { type: 'assistant', session_id: 'sw-2', text: 'recovered B and C' };
          yield { type: 'result', session_id: 'sw-2', subtype: 'success', input_tokens: 4, output_tokens: 4 };
        }
      },
    };

    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');

    await daemon.deliver('alpha', 'boss', 'worker', 'msg-a', 'settled-before-result');
    await vi.waitFor(
      () =>
        expect(
          running.busEvents().some((e) => e.from === 'worker' && e.msg === 'done A'),
        ).toBe(true),
      { timeout: 3_000 },
    );

    await daemon.deliver('alpha', 'boss', 'worker', 'msg-b', 'pulled-after-result-1');
    await daemon.deliver('alpha', 'boss', 'worker', 'msg-c', 'pulled-after-result-2');

    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });

    const freshJoined = workerProcessPrompts[1].join('\n\n');
    expect(freshJoined).not.toContain('settled-before-result');
    expect(freshJoined).toContain('pulled-after-result-1');
    expect(freshJoined).toContain('pulled-after-result-2');
    expect(freshJoined.indexOf('pulled-after-result-1')).toBeLessThan(
      freshJoined.indexOf('pulled-after-result-2'),
    );
  });

  it('still names an open task in the recovery note even when its dispatch was settled many turns ago', async () => {
    const workerProcessPrompts: string[][] = [];
    let workerTurn = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        const log: string[] = [];
        if (roleId === 'worker') workerProcessPrompts.push(log);
        for await (const raw of args.prompt) {
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sb', text: 'ok' };
            yield { type: 'result', session_id: 'sb', subtype: 'success', input_tokens: 1, output_tokens: 1 };
            continue;
          }
          log.push(...deliveredMessages(raw.message.content));
          const turn = ++workerTurn;
          if (turn <= 3) {
            yield { type: 'assistant', session_id: 'sw-old', text: `done-turn-${turn}` };
            yield { type: 'result', session_id: 'sw-old', subtype: 'success', input_tokens: 3, output_tokens: 3 };
          } else if (turn === 4) {
            yield {
              type: 'result',
              session_id: 'sw-old',
              subtype: 'success',
              is_error: true,
              text: 'Prompt is too long',
              input_tokens: 0,
              output_tokens: 0,
            };
          } else {
            yield { type: 'assistant', session_id: 'sw-fresh', text: 'resumed open task' };
            yield { type: 'result', session_id: 'sw-fresh', subtype: 'success', input_tokens: 3, output_tokens: 3 };
          }
        }
      },
    };

    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');

    const task = JSON.parse(
      dagCreateTask(
        daemon,
        'alpha',
        'boss',
        'implement ledger compaction',
        'worker',
        [],
        undefined,
        'compact entries older than 7 days',
      ),
    );
    await vi.waitFor(() => expect(workerTurn).toBe(1), { timeout: 3_000 });

    await daemon.deliver('alpha', 'boss', 'worker', 's2', 'settled-followup-two');
    await vi.waitFor(() => expect(workerTurn).toBe(2), { timeout: 3_000 });

    await daemon.deliver('alpha', 'boss', 'worker', 's3', 'settled-followup-three');
    await vi.waitFor(() => expect(workerTurn).toBe(3), { timeout: 3_000 });

    await daemon.deliver('alpha', 'boss', 'worker', 's4', 'overflowing-followup-four');
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-fresh'), {
      timeout: 3_000,
    });

    const freshMsgs = workerProcessPrompts[1];
    const freshJoined = freshMsgs.join('\n\n');
    const noteLine = freshJoined
      .split('\n\n')
      .find((p) => p.startsWith(CONTEXT_LIMIT_NOTE_PREFIX));
    expect(noteLine).toBeDefined();
    expect(noteLine).toContain(task.id);
    expect(noteLine).toContain('implement ledger compaction');
    expect(freshJoined).toContain('compact entries older than 7 days');
    expect(freshJoined).toContain('overflowing-followup-four');
    expect(freshJoined).not.toContain('settled-followup-two');
    expect(freshJoined).not.toContain('settled-followup-three');
  });
});
