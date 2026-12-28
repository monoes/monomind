// packages/@monomind/cli/__tests__/orgrt/context-limit-command-lifecycle.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTEXT_LIMIT_NOTE_PREFIX } from '../../src/orgrt/context-limit.js';
import type { OrgDaemon } from '../../src/orgrt/daemon.js';
import {
  countOccurrences,
  createLifecycleOrgRoot,
  defaultFreshProc,
  execErrorResult,
  interruptedResult,
  lifecycle,
  maxTurnsResult,
  okResult,
  overflowResult,
  pullBatch,
  startLifecycleWorker,
  UNCERTAIN_LINE_RE,
  UUID_RE,
} from './support/lifecycle-worker-harness.js';

let root: string;
let daemon: OrgDaemon | undefined;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = createLifecycleOrgRoot('orgrt-ctx-lifecycle-');
});

afterEach(async () => {
  await daemon?.stopAll().catch(() => {});
  daemon = undefined;
  vi.unstubAllEnvs();
});

async function start(onProc: Parameters<typeof startLifecycleWorker>[1]) {
  const res = await startLifecycleWorker(root, onProc);
  daemon = res.daemon;
  return res;
}

describe('command_lifecycle batch settlement in measured event order', () => {
  it('folded: settles mid-turn B when B started before Turn 1 result (completed before or after result)', async () => {
    let pulled = 0;
    const { running, workerPrompts, workerUuids } = await start(
      async function* (proc, it, log, uuids) {
        if (proc > 1) return yield* defaultFreshProc()(it, log, uuids);
        const a = (await pullBatch(it, log, uuids))!;
        pulled++;
        yield lifecycle('sw-1', a.uuid, 'queued');
        yield lifecycle('sw-1', a.uuid, 'started');
        yield { type: 'assistant', session_id: 'sw-1', text: 'tool running on A' };

        const b = (await pullBatch(it, log, uuids))!;
        pulled++;
        yield lifecycle('sw-1', b.uuid, 'queued');
        yield lifecycle('sw-1', b.uuid, 'started');
        yield { type: 'assistant', session_id: 'sw-1', text: 'done A and B' };
        yield lifecycle('sw-1', b.uuid, 'completed');
        yield okResult('sw-1', 5);
        yield lifecycle('sw-1', a.uuid, 'completed');

        const c = (await pullBatch(it, log, uuids))!;
        pulled++;
        yield lifecycle('sw-1', c.uuid, 'queued');
        yield overflowResult('sw-1');
      },
    );

    for (const [i, body] of ['mail-A-folded', 'mail-B-folded', 'mail-C-overflow'].entries()) {
      await daemon!.deliver('alpha', 'boss', 'worker', `m-${i}`, body);
      await vi.waitFor(() => expect(pulled).toBe(i + 1), { timeout: 3_000 });
    }
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });

    const freshJoined = workerPrompts[1].join('\n\n');
    expect(freshJoined).toContain(CONTEXT_LIMIT_NOTE_PREFIX);
    expect(freshJoined).not.toContain('mail-A-folded');
    expect(freshJoined).not.toContain('mail-B-folded');
    expect(countOccurrences(freshJoined, 'mail-C-overflow')).toBe(1);
    expect(freshJoined).not.toMatch(UNCERTAIN_LINE_RE);
    expect(workerUuids[0].every((u) => UUID_RE.test(u))).toBe(true);
  });

  it('own turn: keeps unstarted mid-turn B unmarked if overflow happens before B starts', async () => {
    let pulled = 0;
    const { running, workerPrompts } = await start(async function* (proc, it, log, uuids) {
      if (proc > 1) return yield* defaultFreshProc()(it, log, uuids);
      const a = (await pullBatch(it, log, uuids))!;
      pulled++;
      yield lifecycle('sw-1', a.uuid, 'queued');
      yield lifecycle('sw-1', a.uuid, 'started');
      yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };

      const b = (await pullBatch(it, log, uuids))!;
      pulled++;
      yield lifecycle('sw-1', b.uuid, 'queued');
      void it.next().catch(() => {});

      yield okResult('sw-1', 4);
      yield lifecycle('sw-1', a.uuid, 'completed');
      yield overflowResult('sw-1');
    });

    await daemon!.deliver('alpha', 'boss', 'worker', 'm-a', 'mail-A-done');
    await vi.waitFor(() => expect(pulled).toBe(1), { timeout: 3_000 });
    await daemon!.deliver('alpha', 'boss', 'worker', 'm-b', 'mail-B-unstarted');
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });

    const freshJoined = workerPrompts[1].join('\n\n');
    expect(freshJoined).not.toContain('mail-A-done');
    expect(countOccurrences(freshJoined, 'mail-B-unstarted')).toBe(1);
    expect(freshJoined).not.toMatch(UNCERTAIN_LINE_RE);
  });

  it('ends a worker that overflows again and again on mail it never starts', async () => {
    let procs = 0;
    const { running } = await start(async function* (_proc, it, log, uuids) {
      const x = (await pullBatch(it, log, uuids))!;
      const sessionId = `sw-${++procs}`;
      yield lifecycle(sessionId, x.uuid, 'queued');
      yield overflowResult(sessionId);
    });

    await daemon!.deliver('alpha', 'boss', 'worker', 'm-x', 'mail-X-too-big');
    await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), {
      timeout: 5_000,
    });
    expect(running.agents.get('worker')?.error).toMatch(/twice in a row|without progress/i);
    expect(procs).toBe(2);
  });

  it('two in one later turn: settles both B and C when Turn 2 starts both together after Turn 1 result', async () => {
    let pulled = 0;
    const { running, workerPrompts } = await start(async function* (proc, it, log, uuids) {
      if (proc > 1) return yield* defaultFreshProc()(it, log, uuids);
      const a = (await pullBatch(it, log, uuids))!;
      pulled++;
      yield lifecycle('sw-1', a.uuid, 'queued');
      yield lifecycle('sw-1', a.uuid, 'started');
      yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };

      const b = (await pullBatch(it, log, uuids))!;
      pulled++;
      yield lifecycle('sw-1', b.uuid, 'queued');
      const c = (await pullBatch(it, log, uuids))!;
      pulled++;
      yield lifecycle('sw-1', c.uuid, 'queued');

      yield okResult('sw-1', 4);
      yield lifecycle('sw-1', a.uuid, 'completed');
      yield lifecycle('sw-1', b.uuid, 'started');
      yield lifecycle('sw-1', c.uuid, 'started');
      yield { type: 'assistant', session_id: 'sw-1', text: 'done B and C' };
      yield lifecycle('sw-1', b.uuid, 'completed');
      yield lifecycle('sw-1', c.uuid, 'completed');
      yield okResult('sw-1', 4);

      const d = (await pullBatch(it, log, uuids))!;
      pulled++;
      yield lifecycle('sw-1', d.uuid, 'queued');
      yield overflowResult('sw-1');
    });

    for (const [i, body] of ['mail-A', 'mail-B-pair', 'mail-C-pair', 'mail-D-after'].entries()) {
      await daemon!.deliver('alpha', 'boss', 'worker', `m-${i}`, body);
      await vi.waitFor(() => expect(pulled).toBe(i + 1), { timeout: 3_000 });
    }
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });

    const freshJoined = workerPrompts[1].join('\n\n');
    expect(freshJoined).not.toContain('mail-A');
    expect(freshJoined).not.toContain('mail-B-pair');
    expect(freshJoined).not.toContain('mail-C-pair');
    expect(countOccurrences(freshJoined, 'mail-D-after')).toBe(1);
    expect(freshJoined).not.toMatch(UNCERTAIN_LINE_RE);
  });

  it('started just after the result: marks B started after A result when B overflows, leaves unstarted C unmarked', async () => {
    let pulled = 0;
    const { running, workerPrompts } = await start(async function* (proc, it, log, uuids) {
      if (proc > 1) return yield* defaultFreshProc()(it, log, uuids);
      const a = (await pullBatch(it, log, uuids))!;
      pulled++;
      yield lifecycle('sw-1', a.uuid, 'queued');
      yield lifecycle('sw-1', a.uuid, 'started');
      yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };

      const b = (await pullBatch(it, log, uuids))!;
      pulled++;
      yield lifecycle('sw-1', b.uuid, 'queued');
      const c = (await pullBatch(it, log, uuids))!;
      pulled++;
      yield lifecycle('sw-1', c.uuid, 'queued');
      void it.next().catch(() => {});

      yield okResult('sw-1', 4);
      yield lifecycle('sw-1', a.uuid, 'completed');
      yield lifecycle('sw-1', b.uuid, 'started');
      yield overflowResult('sw-1');
    });

    for (const [i, body] of ['mail-A', 'mail-B-just-after', 'mail-C-waiting'].entries()) {
      await daemon!.deliver('alpha', 'boss', 'worker', `m-${i}`, body);
      await vi.waitFor(() => expect(pulled).toBe(i + 1), { timeout: 3_000 });
    }
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });

    const freshMsgs = workerPrompts[1];
    const freshJoined = freshMsgs.join('\n\n');
    expect(freshJoined).not.toContain('mail-A');
    expect(countOccurrences(freshJoined, 'mail-B-just-after')).toBe(1);
    expect(countOccurrences(freshJoined, 'mail-C-waiting')).toBe(1);
    expect(freshJoined.indexOf('mail-B-just-after')).toBeLessThan(
      freshJoined.indexOf('mail-C-waiting'),
    );
    expect(freshMsgs.find((m) => m.includes('mail-B-just-after'))!.split('\n')[0]).toMatch(
      UNCERTAIN_LINE_RE,
    );
    expect(freshMsgs.find((m) => m.includes('mail-C-waiting'))!).not.toMatch(UNCERTAIN_LINE_RE);
  });

  it.each(['folded-B', 'own-turn-chain'] as const)(
    'stops marking mail once answered when command_lifecycle events are present (%s): nothing is marked',
    async (variant) => {
      let step = 0;
      const { running, workerPrompts, workerUuids } = await start(
        async function* (proc, it, log, uuids) {
          if (proc > 1) return yield* defaultFreshProc()(it, log, uuids);
          const a = (await pullBatch(it, log, uuids))!;
          yield lifecycle('sw-1', a.uuid, 'queued');
          yield lifecycle('sw-1', a.uuid, 'started');
          yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };
          step = 1;

          const b = (await pullBatch(it, log, uuids))!;
          yield lifecycle('sw-1', b.uuid, 'queued');
          if (variant === 'folded-B') {
            yield lifecycle('sw-1', b.uuid, 'started');
            yield lifecycle('sw-1', b.uuid, 'completed');
            yield okResult('sw-1', 4);
            yield lifecycle('sw-1', a.uuid, 'completed');
            for (const n of [2, 3]) {
              step = n;
              const next = (await pullBatch(it, log, uuids))!;
              yield lifecycle('sw-1', next.uuid, 'queued');
              yield lifecycle('sw-1', next.uuid, 'started');
              yield { type: 'assistant', session_id: 'sw-1', text: `turn ${n}` };
              yield okResult('sw-1', 4);
              yield lifecycle('sw-1', next.uuid, 'completed');
            }
            step = 4;
            const e = (await pullBatch(it, log, uuids))!;
            yield lifecycle('sw-1', e.uuid, 'queued');
            yield overflowResult('sw-1');
            return;
          }
          yield okResult('sw-1', 4);
          yield lifecycle('sw-1', a.uuid, 'completed');
          let current = b;
          for (const n of [2, 3, 4]) {
            yield lifecycle('sw-1', current.uuid, 'started');
            step = n;
            const next = (await pullBatch(it, log, uuids))!;
            yield lifecycle('sw-1', next.uuid, 'queued');
            yield { type: 'assistant', session_id: 'sw-1', text: `turn ${n}` };
            yield okResult('sw-1', 4);
            yield lifecycle('sw-1', current.uuid, 'completed');
            current = next;
          }
          yield overflowResult('sw-1');
        },
      );

      for (const [i, payload] of ['mail-A', 'mail-B', 'mail-C', 'mail-D'].entries()) {
        await daemon!.deliver('alpha', 'boss', 'worker', `msg-${i}`, payload);
        await vi.waitFor(() => expect(step).toBe(i + 1), { timeout: 3_000 });
      }
      await daemon!.deliver('alpha', 'boss', 'worker', 'msg-e', 'mail-E');
      await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
        timeout: 3_000,
      });

      const freshJoined = workerPrompts[1].join('\n\n');
      expect(freshJoined).toContain('mail-E');
      expect(freshJoined).not.toMatch(/mail-[A-D]/);
      expect(freshJoined).not.toMatch(UNCERTAIN_LINE_RE);
      expect(workerUuids[0].every((u) => UUID_RE.test(u))).toBe(true);
    },
  );

  it.each([
    ['error', execErrorResult],
    ['interrupt', interruptedResult],
    ['max-turns', maxTurnsResult],
  ] as const)(
    'after an %s result nothing is settled: started batches are marked and unstarted batches are unmarked',
    async (_kind, makeStopResult) => {
      let pulled = 0;
      const { running, workerPrompts } = await start(async function* (proc, it, log, uuids) {
        if (proc > 1) return yield* defaultFreshProc()(it, log, uuids);
        const a = (await pullBatch(it, log, uuids))!;
        pulled++;
        yield lifecycle('sw-1', a.uuid, 'queued');
        yield lifecycle('sw-1', a.uuid, 'started');
        yield { type: 'assistant', session_id: 'sw-1', text: 'partial work on A' };

        const b = (await pullBatch(it, log, uuids))!;
        pulled++;
        yield lifecycle('sw-1', b.uuid, 'queued');
        void it.next().catch(() => {});

        yield makeStopResult('sw-1');
        yield overflowResult('sw-1');
      });

      await daemon!.deliver('alpha', 'boss', 'worker', 'm-a', 'mail-A-started');
      await vi.waitFor(() => expect(pulled).toBe(1), { timeout: 3_000 });
      await daemon!.deliver('alpha', 'boss', 'worker', 'm-b', 'mail-B-queued-only');
      await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
        timeout: 3_000,
      });

      const freshMsgs = workerPrompts[1];
      const freshJoined = freshMsgs.join('\n\n');
      expect(countOccurrences(freshJoined, 'mail-A-started')).toBe(1);
      expect(countOccurrences(freshJoined, 'mail-B-queued-only')).toBe(1);
      expect(freshJoined.indexOf('mail-A-started')).toBeLessThan(
        freshJoined.indexOf('mail-B-queued-only'),
      );
      expect(freshMsgs.find((m) => m.includes('mail-A-started'))!.split('\n')[0]).toMatch(
        UNCERTAIN_LINE_RE,
      );
      expect(freshMsgs.find((m) => m.includes('mail-B-queued-only'))!).not.toMatch(
        UNCERTAIN_LINE_RE,
      );
    },
  );

  it('resume with a new session: recovery starts a fresh session with new uuids and clean lifecycle state', async () => {
    let pulled = 0;
    let sw2Settled = false;
    const { running, workerPrompts, workerUuids, workerResumes } = await start(
      async function* (proc, it, log, uuids) {
        if (proc === 1) {
          const a = (await pullBatch(it, log, uuids))!;
          pulled++;
          yield lifecycle('sw-1', a.uuid, 'queued');
          yield lifecycle('sw-1', a.uuid, 'started');
          yield { type: 'assistant', session_id: 'sw-1', text: 'working on A' };
          const b = (await pullBatch(it, log, uuids))!;
          pulled++;
          yield lifecycle('sw-1', b.uuid, 'queued');
          yield lifecycle('sw-1', b.uuid, 'started');
          yield lifecycle('sw-1', b.uuid, 'completed');
          yield okResult('sw-1', 4);
          yield lifecycle('sw-1', a.uuid, 'completed');

          const c = (await pullBatch(it, log, uuids))!;
          pulled++;
          yield lifecycle('sw-1', c.uuid, 'queued');
          yield lifecycle('sw-1', c.uuid, 'started');
          yield { type: 'assistant', session_id: 'sw-1', text: 'partial C' };
          const d = (await pullBatch(it, log, uuids))!;
          pulled++;
          yield lifecycle('sw-1', d.uuid, 'queued');
          void it.next().catch(() => {});
          yield overflowResult('sw-1');
          return;
        }
        if (proc === 2) {
          while (!log.some((m) => m.includes('mail-E-fresh'))) {
            const batch = (await pullBatch(it, log, uuids))!;
            yield lifecycle('sw-2', batch.uuid, 'queued');
            yield lifecycle('sw-2', batch.uuid, 'started');
            yield { type: 'assistant', session_id: 'sw-2', text: 'handled in sw-2' };
            yield okResult('sw-2', 3);
            yield lifecycle('sw-2', batch.uuid, 'completed');
          }
          sw2Settled = true;
          const f = (await pullBatch(it, log, uuids))!;
          yield lifecycle('sw-2', f.uuid, 'queued');
          yield overflowResult('sw-2');
          return;
        }
        yield* defaultFreshProc('sw-3')(it, log, uuids);
      },
    );

    for (const [i, body] of ['mail-A-1', 'mail-B-1', 'mail-C-1', 'mail-D-1'].entries()) {
      await daemon!.deliver('alpha', 'boss', 'worker', `s1-${i}`, body);
      await vi.waitFor(() => expect(pulled).toBe(i + 1), { timeout: 3_000 });
    }
    await daemon!.deliver('alpha', 'boss', 'worker', 's2-e', 'mail-E-fresh');
    await vi.waitFor(() => expect(sw2Settled).toBe(true), { timeout: 3_000 });
    await daemon!.deliver('alpha', 'boss', 'worker', 's2-f', 'mail-F-second-overflow');
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-3'), {
      timeout: 3_000,
    });

    expect(workerResumes).toEqual([undefined, undefined, undefined]);
    const sw2Joined = workerPrompts[1].join('\n\n');
    expect(sw2Joined).not.toContain('mail-A-1');
    expect(sw2Joined).not.toContain('mail-B-1');
    expect(countOccurrences(sw2Joined, 'mail-C-1')).toBe(1);
    expect(countOccurrences(sw2Joined, 'mail-D-1')).toBe(1);
    expect(workerPrompts[1].find((m) => m.includes('mail-C-1'))!).toMatch(UNCERTAIN_LINE_RE);
    expect(workerPrompts[1].find((m) => m.includes('mail-D-1'))!).not.toMatch(UNCERTAIN_LINE_RE);
    const seenSet1 = new Set(workerUuids[0]);
    expect(workerUuids[1].every((u) => UUID_RE.test(u) && !seenSet1.has(u))).toBe(true);
    const sw3Joined = workerPrompts[2].join('\n\n');
    expect(sw3Joined).toContain('mail-F-second-overflow');
    expect(sw3Joined).not.toMatch(/mail-[A-E]/);
    expect(sw3Joined).not.toMatch(UNCERTAIN_LINE_RE);
  });

  /** Batches of same-tick mail; every pulled batch starts at once (folded). */
  async function foldedRun(batches: string[][], succeedAfter?: number) {
    let pulled = 0;
    const { running, workerPrompts } = await start(async function* (proc, it, log, uuids) {
      if (proc > 1) return yield* defaultFreshProc()(it, log, uuids);
      for (let i = 0; i < batches.length; i++) {
        const b = (await pullBatch(it, log, uuids))!;
        expect(b.parts).toHaveLength(batches[i].length);
        yield lifecycle('sw-1', b.uuid, 'queued');
        yield lifecycle('sw-1', b.uuid, 'started');
        yield { type: 'assistant', session_id: 'sw-1', text: `working ${i}` };
        if (i === succeedAfter) yield okResult('sw-1', 4);
        pulled++;
      }
      yield overflowResult('sw-1');
    });
    for (const [i, batch] of batches.entries()) {
      await Promise.all(
        batch.map((body) => daemon!.deliver('alpha', 'boss', 'worker', body, `<${body}>`)),
      );
      await vi.waitFor(() => expect(pulled).toBe(i + 1), { timeout: 3_000 });
    }
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
      timeout: 3_000,
    });
    await vi.waitFor(() => {
      const mailbox = running.agents.get('worker')!.mailbox;
      expect(mailbox.queuedCount).toBe(0);
      expect(mailbox.turnActive).toBe(false);
    });
    return workerPrompts[1];
  }
  const single = (n: number) => Array.from({ length: n }, (_, i) => [`m${i}`]);

  it.each([
    ['one message starts the turn', [['a1'], ...single(11)]],
    ['a merged batch starts the turn', [['a1', 'a2'], ...single(11)]],
  ])('re-sends every started message once, marked, past the fallback cap: %s', async (_n, sent) => {
    const fresh = await foldedRun(sent);
    for (const body of sent.flat()) {
      const hits = fresh.filter((m) => m.includes(`<${body}>`));
      expect(hits, body).toHaveLength(1);
      expect(countOccurrences(hits[0], `<${body}>`), body).toBe(1);
      expect(hits[0], body).toMatch(UNCERTAIN_LINE_RE);
    }
  });

  it('does not re-send a merged batch that was folded into a successful turn', async () => {
    const fresh = (await foldedRun([['a1'], ['b1', 'b2'], ['c1']], 1)).join('\n\n');
    expect(fresh).not.toMatch(/<(?:a1|b1|b2)>/);
    expect(countOccurrences(fresh, '<c1>')).toBe(1);
  });
});
