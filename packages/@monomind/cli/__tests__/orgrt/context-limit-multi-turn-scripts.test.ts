// packages/@monomind/cli/__tests__/orgrt/context-limit-multi-turn-scripts.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgDaemon } from '../../src/orgrt/daemon.js';
import {
  countOccurrences,
  createLifecycleOrgRoot,
  defaultFreshProc,
  lifecycle,
  maxTurnsResult,
  okResult,
  overflowResult,
  type PulledBatch,
  pullBatch,
  startLifecycleWorker,
  UNCERTAIN_LINE_RE,
} from './support/lifecycle-worker-harness.js';

let root: string;
let daemon: OrgDaemon | undefined;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = createLifecycleOrgRoot('orgrt-ctx-scripts-');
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

describe('multi-turn scripts with and without command_lifecycle events', () => {
  it.each([false, true] as const)(
    'pA a pB ok pC a ok pD a ok ov preserves D across overflow (withEvents=%s)',
    async (withEvents) => {
      let pulled = 0;
      const { running, workerPrompts } = await start(async function* (proc, it, log, uuids) {
        if (proc > 1) return yield* defaultFreshProc()(it, log, uuids);
        const a = (await pullBatch(it, log, uuids))!;
        pulled++;
        if (withEvents) {
          yield lifecycle('sw-1', a.uuid, 'queued');
          yield lifecycle('sw-1', a.uuid, 'started');
        }
        yield { type: 'assistant', session_id: 'sw-1', text: 'turn A' };

        const b = (await pullBatch(it, log, uuids))!;
        pulled++;
        if (withEvents) yield lifecycle('sw-1', b.uuid, 'queued');
        yield okResult('sw-1', 3);
        if (withEvents) {
          yield lifecycle('sw-1', a.uuid, 'completed');
          yield lifecycle('sw-1', b.uuid, 'started');
        }

        const c = (await pullBatch(it, log, uuids))!;
        pulled++;
        if (withEvents) yield lifecycle('sw-1', c.uuid, 'queued');
        yield { type: 'assistant', session_id: 'sw-1', text: 'turn B' };
        yield okResult('sw-1', 3);
        if (withEvents) {
          yield lifecycle('sw-1', b.uuid, 'completed');
          yield lifecycle('sw-1', c.uuid, 'started');
        }

        const d = (await pullBatch(it, log, uuids))!;
        pulled++;
        if (withEvents) yield lifecycle('sw-1', d.uuid, 'queued');
        void it.next().catch(() => {});
        yield { type: 'assistant', session_id: 'sw-1', text: 'turn C' };
        yield okResult('sw-1', 3);
        if (withEvents) yield lifecycle('sw-1', c.uuid, 'completed');
        yield overflowResult('sw-1');
      });

      for (const [i, body] of ['script1-A', 'script1-B', 'script1-C', 'script1-D'].entries()) {
        await daemon!.deliver('alpha', 'boss', 'worker', `s1-${i}`, body);
        await vi.waitFor(() => expect(pulled).toBe(i + 1), { timeout: 3_000 });
      }
      await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
        timeout: 3_000,
      });

      const freshJoined = workerPrompts[1].join('\n\n');
      expect(freshJoined).not.toContain('script1-A');
      expect(freshJoined).not.toContain('script1-B');
      expect(freshJoined).not.toContain('script1-C');
      expect(countOccurrences(freshJoined, 'script1-D')).toBe(1);
      if (withEvents) expect(freshJoined).not.toMatch(UNCERTAIN_LINE_RE);
      else expect(freshJoined).toMatch(UNCERTAIN_LINE_RE);
    },
  );

  it.each([
    ['pA a pB mt pC a ok ov', false, false],
    ['pA a pB mt pC a ok ov', false, true],
    ['pA a pB pC mt a ok ov', true, false],
    ['pA a pB pC mt a ok ov', true, true],
  ] as const)(
    '%s preserves C after max-turns result (withEvents=%s)',
    async (_label, pullCMidTurn, withEvents) => {
      let pulled = 0;
      const { running, workerPrompts } = await start(async function* (proc, it, log, uuids) {
        if (proc > 1) return yield* defaultFreshProc()(it, log, uuids);
        const a = (await pullBatch(it, log, uuids))!;
        pulled++;
        if (withEvents) {
          yield lifecycle('sw-1', a.uuid, 'queued');
          yield lifecycle('sw-1', a.uuid, 'started');
        }
        yield { type: 'assistant', session_id: 'sw-1', text: 'turn A' };

        const b = (await pullBatch(it, log, uuids))!;
        pulled++;
        if (withEvents) yield lifecycle('sw-1', b.uuid, 'queued');

        let c: PulledBatch | undefined;
        if (pullCMidTurn) {
          c = (await pullBatch(it, log, uuids))!;
          pulled++;
          if (withEvents) yield lifecycle('sw-1', c.uuid, 'queued');
        }

        yield maxTurnsResult('sw-1');
        if (withEvents) yield lifecycle('sw-1', b.uuid, 'started');

        if (!pullCMidTurn) {
          c = (await pullBatch(it, log, uuids))!;
          pulled++;
          if (withEvents) yield lifecycle('sw-1', c.uuid, 'queued');
        }
        void it.next().catch(() => {});
        yield { type: 'assistant', session_id: 'sw-1', text: 'turn B' };
        yield okResult('sw-1', 3);
        if (withEvents) yield lifecycle('sw-1', b.uuid, 'completed');
        yield overflowResult('sw-1');
      });

      for (const [i, body] of ['mt-A', 'mt-B', 'mt-C'].entries()) {
        await daemon!.deliver('alpha', 'boss', 'worker', `mt-${i}`, body);
        await vi.waitFor(() => expect(pulled).toBe(i + 1), { timeout: 3_000 });
      }
      await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
        timeout: 3_000,
      });

      const freshJoined = workerPrompts[1].join('\n\n');
      expect(freshJoined).not.toContain('mt-A');
      expect(freshJoined).not.toContain('mt-B');
      expect(countOccurrences(freshJoined, 'mt-C')).toBe(1);
      if (withEvents) expect(freshJoined).not.toMatch(UNCERTAIN_LINE_RE);
      else expect(freshJoined).toMatch(UNCERTAIN_LINE_RE);
    },
  );

  it.each([false, true] as const)(
    'control pA a pB ok pC a ok a pD ov keeps C marked and D present unmarked (withEvents=%s)',
    async (withEvents) => {
      let pulled = 0;
      const { running, workerPrompts } = await start(async function* (proc, it, log, uuids) {
        if (proc > 1) return yield* defaultFreshProc()(it, log, uuids);
        const a = (await pullBatch(it, log, uuids))!;
        pulled++;
        if (withEvents) {
          yield lifecycle('sw-1', a.uuid, 'queued');
          yield lifecycle('sw-1', a.uuid, 'started');
        }
        yield { type: 'assistant', session_id: 'sw-1', text: 'turn A' };

        const b = (await pullBatch(it, log, uuids))!;
        pulled++;
        if (withEvents) yield lifecycle('sw-1', b.uuid, 'queued');
        yield okResult('sw-1', 3);
        if (withEvents) {
          yield lifecycle('sw-1', a.uuid, 'completed');
          yield lifecycle('sw-1', b.uuid, 'started');
        }

        const c = (await pullBatch(it, log, uuids))!;
        pulled++;
        if (withEvents) yield lifecycle('sw-1', c.uuid, 'queued');
        yield { type: 'assistant', session_id: 'sw-1', text: 'turn B' };
        yield okResult('sw-1', 3);
        if (withEvents) {
          yield lifecycle('sw-1', b.uuid, 'completed');
          yield lifecycle('sw-1', c.uuid, 'started');
        }

        yield { type: 'assistant', session_id: 'sw-1', text: 'turn C speaking' };
        const d = (await pullBatch(it, log, uuids))!;
        pulled++;
        if (withEvents) yield lifecycle('sw-1', d.uuid, 'queued');
        void it.next().catch(() => {});
        yield overflowResult('sw-1');
      });

      for (const [i, body] of ['ctrl-A', 'ctrl-B', 'ctrl-C', 'ctrl-D'].entries()) {
        await daemon!.deliver('alpha', 'boss', 'worker', `ctrl-${i}`, body);
        await vi.waitFor(() => expect(pulled).toBe(i + 1), { timeout: 3_000 });
      }
      await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sw-2'), {
        timeout: 3_000,
      });

      const freshMsgs = workerPrompts[1];
      const freshJoined = freshMsgs.join('\n\n');
      expect(freshJoined).not.toContain('ctrl-A');
      expect(freshJoined).not.toContain('ctrl-B');
      expect(countOccurrences(freshJoined, 'ctrl-C')).toBe(1);
      expect(countOccurrences(freshJoined, 'ctrl-D')).toBe(1);
      expect(freshMsgs.find((m) => m.includes('ctrl-C'))!).toMatch(UNCERTAIN_LINE_RE);
      expect(freshMsgs.find((m) => m.includes('ctrl-D'))!).not.toMatch(UNCERTAIN_LINE_RE);
    },
  );
});
