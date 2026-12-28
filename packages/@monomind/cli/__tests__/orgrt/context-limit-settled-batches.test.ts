// packages/@monomind/cli/__tests__/orgrt/context-limit-settled-batches.test.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { CONTEXT_LIMIT_NOTE_PREFIX } from '../../src/orgrt/context-limit.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import type { RunningOrg } from '../../src/orgrt/daemon-types.js';
import { dagCreateTask } from '../../src/orgrt/decisions.js';
import { askHumanRecord } from '../../src/orgrt/questions.js';
import { deliveredMessages } from './support/delivered.js';

let root: string;
let daemon: OrgDaemon | undefined;

const UNCERTAIN_LINE_RE = /may already have been handled[^\n]*check[^\n]*before acting/i;

type MailKind = 'plain mail' | 'human message';

async function sendToWorker(
  d: OrgDaemon,
  kind: MailKind,
  tag: string,
  payload: string,
): Promise<void> {
  if (kind === 'plain mail') {
    await d.deliver('alpha', 'boss', 'worker', tag, payload);
    return;
  }
  const { questionId } = await askHumanRecord(d, 'alpha', 'worker', `question-${tag}`, false);
  const res = await d.answerQuestion('alpha', 'worker', questionId, payload);
  expect(res.ok).toBe(true);
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

const okResult = (session_id: string, tokens = 3): AgentMessage => ({
  type: 'result',
  session_id,
  subtype: 'success',
  input_tokens: tokens,
  output_tokens: tokens,
});

const overflowResult = (session_id: string): AgentMessage => ({
  type: 'result',
  session_id,
  subtype: 'success',
  is_error: true,
  text: 'Prompt is too long',
  input_tokens: 0,
  output_tokens: 0,
});

async function pullNext(it: AsyncIterator<unknown>, log: string[]): Promise<boolean> {
  const next = await it.next();
  if (next.done) return false;
  log.push(...deliveredMessages((next.value as any).message.content));
  return true;
}

async function startWorkerTest(
  firstProc: (
    it: AsyncIterator<unknown>,
    log: string[],
  ) => AsyncGenerator<AgentMessage, void, unknown>,
): Promise<{ running: RunningOrg; workerProcessPrompts: string[][] }> {
  const workerProcessPrompts: string[][] = [];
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
      workerProcessPrompts.push(log);
      const it = args.prompt[Symbol.asyncIterator]();
      if (proc === 1) {
        yield* firstProc(it, log);
        return;
      }
      for await (const raw of { [Symbol.asyncIterator]: () => it }) {
        log.push(...deliveredMessages((raw as any).message.content));
        yield { type: 'assistant', session_id: 'sw-2', text: 'handled fresh' };
        yield okResult('sw-2', 3);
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
  return { running: await daemon.startOrg('alpha'), workerProcessPrompts };
}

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
  it.each(['plain mail', 'human message'] as const)(
    'keeps mid-turn B when B gets its own turn and overflows (%s): B arrives once, marked',
    async (kind) => {
      let promptAPulled!: () => void;
      const gateA = new Promise<void>((r) => {
        promptAPulled = r;
      });
      const { running, workerProcessPrompts } = await startWorkerTest(async function* (it, log) {
        if (!(await pullNext(it, log))) return;
        yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };
        promptAPulled();

        if (!(await pullNext(it, log))) return;
        const eagerReadAhead = it.next();
        void eagerReadAhead.catch(() => {});

        yield okResult('sw-1', 5);
        yield overflowResult('sw-1');
      });

      await daemon!.deliver('alpha', 'boss', 'worker', 'msg-a', 'payload-A-settled');
      await gateA;
      await sendToWorker(daemon!, kind, 'msg-b', 'payload-B-own-turn');
      await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
        timeout: 3_000,
      });

      const freshMsgs = workerProcessPrompts[1];
      const freshJoined = freshMsgs.join('\n\n');
      expect(freshJoined).toContain(CONTEXT_LIMIT_NOTE_PREFIX);
      expect(freshJoined).not.toContain('payload-A-settled');
      expect(countOccurrences(freshJoined, 'payload-B-own-turn')).toBe(1);

      const bEntry = freshMsgs.find((m) => m.includes('payload-B-own-turn'))!;
      expect(bEntry).toBeDefined();
      const [firstLine] = bEntry.split('\n');
      expect(firstLine).toMatch(UNCERTAIN_LINE_RE);
      expect(bEntry.indexOf(firstLine)).toBeLessThan(bEntry.indexOf('payload-B-own-turn'));
    },
  );

  it.each(['plain mail', 'human message'] as const)(
    'marks folded mid-turn B and sends later C normally when C overflows (%s)',
    async (kind) => {
      let promptAPulled!: () => void;
      const gateA = new Promise<void>((r) => {
        promptAPulled = r;
      });
      const { running, workerProcessPrompts } = await startWorkerTest(async function* (it, log) {
        if (!(await pullNext(it, log))) return;
        yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };
        promptAPulled();

        if (!(await pullNext(it, log))) return;
        yield { type: 'assistant', session_id: 'sw-1', text: 'folded B and finished both' };
        yield okResult('sw-1', 5);

        if (!(await pullNext(it, log))) return;
        yield overflowResult('sw-1');
      });

      await daemon!.deliver('alpha', 'boss', 'worker', 'msg-a', 'payload-A-settled');
      await gateA;
      await sendToWorker(daemon!, kind, 'msg-b', 'payload-B-folded');
      await vi.waitFor(
        () =>
          expect(
            running.busEvents().some((e) => e.from === 'worker' && e.msg?.includes('folded B')),
          ).toBe(true),
        { timeout: 3_000 },
      );

      await sendToWorker(daemon!, kind, 'msg-c', 'payload-C-overflowed');
      await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
        timeout: 3_000,
      });

      const freshMsgs = workerProcessPrompts[1];
      const freshJoined = freshMsgs.join('\n\n');
      expect(freshJoined).toContain(CONTEXT_LIMIT_NOTE_PREFIX);
      expect(freshJoined).not.toContain('payload-A-settled');
      expect(countOccurrences(freshJoined, 'payload-B-folded')).toBe(1);
      expect(countOccurrences(freshJoined, 'payload-C-overflowed')).toBe(1);
      expect(freshJoined.indexOf('payload-B-folded')).toBeLessThan(
        freshJoined.indexOf('payload-C-overflowed'),
      );

      const bEntry = freshMsgs.find((m) => m.includes('payload-B-folded'))!;
      const cEntry = freshMsgs.find((m) => m.includes('payload-C-overflowed'))!;
      expect(bEntry.split('\n')[0]).toMatch(UNCERTAIN_LINE_RE);
      expect(cEntry).not.toMatch(UNCERTAIN_LINE_RE);
    },
  );

  it.each(['plain mail', 'human message'] as const)(
    'settles uncertain B once B finishes its own turn, so a later C overflow sends only C (%s)',
    async (kind) => {
      let promptAPulled!: () => void;
      const gateA = new Promise<void>((r) => {
        promptAPulled = r;
      });
      const { running, workerProcessPrompts } = await startWorkerTest(async function* (it, log) {
        if (!(await pullNext(it, log))) return;
        yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };
        promptAPulled();

        if (!(await pullNext(it, log))) return;
        yield okResult('sw-1', 4);
        yield { type: 'assistant', session_id: 'sw-1', text: 'finished B turn' };
        yield okResult('sw-1', 4);

        if (!(await pullNext(it, log))) return;
        yield overflowResult('sw-1');
      });

      await daemon!.deliver('alpha', 'boss', 'worker', 'msg-a', 'payload-A-settled');
      await gateA;
      await sendToWorker(daemon!, kind, 'msg-b', 'payload-B-settled-next');
      await vi.waitFor(
        () =>
          expect(
            running.busEvents().some((e) => e.from === 'worker' && e.msg === 'finished B turn'),
          ).toBe(true),
        { timeout: 3_000 },
      );

      await sendToWorker(daemon!, kind, 'msg-c', 'payload-C-only');
      await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
        timeout: 3_000,
      });

      const freshJoined = workerProcessPrompts[1].join('\n\n');
      expect(freshJoined).not.toContain('payload-A-settled');
      expect(freshJoined).not.toContain('payload-B-settled-next');
      expect(countOccurrences(freshJoined, 'payload-C-only')).toBe(1);
      expect(freshJoined).not.toMatch(UNCERTAIN_LINE_RE);
    },
  );

  it.each([
    ['C is pulled before the queued B turn says anything', false],
    ['B and C are both pulled mid-turn and each gets its own turn', true],
  ] as const)('keeps C, marked, when C overflows after B finished: %s', async (_name, midTurn) => {
    let pulled = 0;
    const { running, workerProcessPrompts } = await startWorkerTest(async function* (it, log) {
      const pull = async () => {
        await pullNext(it, log);
        pulled++;
      };
      await pull();
      yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };
      await pull();
      if (midTurn) await pull();
      yield okResult('sw-1', 4);
      if (!midTurn) await pull();
      void it.next().catch(() => {});
      yield { type: 'assistant', session_id: 'sw-1', text: 'finished B turn' };
      yield okResult('sw-1', 4);
      yield overflowResult('sw-1');
    });

    // Mail that quotes our own prefixes is content, not a recovery note.
    const quoted = '[system:uncertain-delivery] seen in a log\n\n[system:context-limit] too';
    const payloads = ['payload-A', 'payload-B', `payload-C\n\n${quoted}`];
    for (const [i, payload] of payloads.entries()) {
      await daemon!.deliver('alpha', 'boss', 'worker', `msg-${i}`, payload);
      await vi.waitFor(() => expect(pulled).toBe(i + 1), { timeout: 3_000 });
    }
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });

    const freshJoined = workerProcessPrompts[1].join('\n\n');
    expect(freshJoined).not.toContain('payload-A');
    expect(freshJoined).not.toContain('payload-B');
    expect(countOccurrences(freshJoined, 'payload-C')).toBe(1);
    expect(freshJoined).toContain(quoted);
    expect(freshJoined).toMatch(UNCERTAIN_LINE_RE);
  });

  it('stops marking mail once the possibly folded messages have been answered', async () => {
    let turn = 0;
    const { running, workerProcessPrompts } = await startWorkerTest(async function* (it, log) {
      await pullNext(it, log);
      yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };
      turn = 1;
      await pullNext(it, log);
      yield okResult('sw-1', 4);
      for (turn = 2; turn <= 3; turn++) {
        await pullNext(it, log);
        yield { type: 'assistant', session_id: 'sw-1', text: `turn ${turn}` };
        yield okResult('sw-1', 4);
      }
      await pullNext(it, log);
      yield overflowResult('sw-1');
    });

    for (const [i, payload] of ['mail-A', 'mail-B', 'mail-C', 'mail-D'].entries()) {
      await daemon!.deliver('alpha', 'boss', 'worker', `msg-${i}`, payload);
      await vi.waitFor(() => expect(turn).toBe(i + 1), { timeout: 3_000 });
    }
    await daemon!.deliver('alpha', 'boss', 'worker', 'msg-e', 'mail-E');
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });

    const freshMsgs = workerProcessPrompts[1];
    const freshJoined = freshMsgs.join('\n\n');
    expect(freshJoined).toContain('mail-E');
    expect(freshJoined).not.toMatch(/mail-[A-C]/);
    expect(freshMsgs.find((m) => m.includes('mail-E'))!).not.toMatch(UNCERTAIN_LINE_RE);
    const marked = freshMsgs.filter((m) => UNCERTAIN_LINE_RE.test(m));
    expect(marked.length).toBeLessThanOrEqual(1);
    if (marked[0]) expect(marked[0]).toContain('mail-D');
  });

  it('does not duplicate uncertain B when mailbox reclaims an unresumed yield on overflow', async () => {
    let promptAPulled!: () => void;
    const gateA = new Promise<void>((r) => {
      promptAPulled = r;
    });
    const { running, workerProcessPrompts } = await startWorkerTest(async function* (it, log) {
      if (!(await pullNext(it, log))) return;
      yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };
      promptAPulled();

      if (!(await pullNext(it, log))) return;
      // No eager 3rd it.next(): mailbox.inFlight still holds B when B's own turn overflows
      yield okResult('sw-1', 4);
      yield overflowResult('sw-1');
    });

    await daemon!.deliver('alpha', 'boss', 'worker', 'msg-a', 'payload-A-settled');
    await gateA;
    await daemon!.deliver('alpha', 'boss', 'worker', 'msg-b', 'payload-B-in-flight');
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });

    const freshMsgs = workerProcessPrompts[1];
    const freshJoined = freshMsgs.join('\n\n');
    expect(countOccurrences(freshJoined, 'payload-B-in-flight')).toBe(1);
    const bEntry = freshMsgs.find((m) => m.includes('payload-B-in-flight'))!;
    expect(bEntry.split('\n')[0]).toMatch(UNCERTAIN_LINE_RE);
  });

  it('re-sends every prompt pulled after the last successful result before an overflow', async () => {
    const { running, workerProcessPrompts } = await startWorkerTest(async function* (it, log) {
      if (!(await pullNext(it, log))) return;
      yield { type: 'assistant', session_id: 'sw-1', text: 'done A' };
      yield okResult('sw-1', 4);

      if (!(await pullNext(it, log))) return;
      if (!(await pullNext(it, log))) return;
      yield overflowResult('sw-1');
    });

    await daemon!.deliver('alpha', 'boss', 'worker', 'msg-a', 'settled-before-result');
    await vi.waitFor(
      () =>
        expect(running.busEvents().some((e) => e.from === 'worker' && e.msg === 'done A')).toBe(
          true,
        ),
      { timeout: 3_000 },
    );

    await daemon!.deliver('alpha', 'boss', 'worker', 'msg-b', 'pulled-after-result-1');
    await daemon!.deliver('alpha', 'boss', 'worker', 'msg-c', 'pulled-after-result-2');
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
    let workerTurn = 0;
    const { running, workerProcessPrompts } = await startWorkerTest(async function* (it, log) {
      while (await pullNext(it, log)) {
        const turn = ++workerTurn;
        if (turn <= 3) {
          yield { type: 'assistant', session_id: 'sw-old', text: `done-turn-${turn}` };
          yield okResult('sw-old', 3);
        } else {
          yield overflowResult('sw-old');
          return;
        }
      }
    });

    const task = JSON.parse(
      dagCreateTask(
        daemon!,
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

    await daemon!.deliver('alpha', 'boss', 'worker', 's2', 'settled-followup-two');
    await vi.waitFor(() => expect(workerTurn).toBe(2), { timeout: 3_000 });

    await daemon!.deliver('alpha', 'boss', 'worker', 's3', 'settled-followup-three');
    await vi.waitFor(() => expect(workerTurn).toBe(3), { timeout: 3_000 });

    await daemon!.deliver('alpha', 'boss', 'worker', 's4', 'overflowing-followup-four');
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });

    const freshJoined = workerProcessPrompts[1].join('\n\n');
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
