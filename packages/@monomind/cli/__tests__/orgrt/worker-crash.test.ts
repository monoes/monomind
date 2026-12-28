// packages/@monomind/cli/__tests__/orgrt/worker-crash.test.ts
// Verifies terminal worker crash transitions running tasks out of 'running'
// and reports unread queued mail to the coordinator.

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { OrgDaemon } from '../../src/orgrt/daemon.js';
import { createHarness, dispatchPatch, gate, okTurn, WAIT } from './lifecycle-fake-model.js';

let activeDaemon: OrgDaemon | undefined;
let release: AbortController;
let root: string;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-worker-crash-'));
  release = new AbortController();
});

afterEach(async () => {
  release.abort();
  await activeDaemon?.stopAll().catch(() => {});
  activeDaemon = undefined;
  vi.unstubAllEnvs();
});

describe('terminal worker crash handling', () => {
  it('fails the crashed worker running task and includes unread mailbox messages in the boss notice', async () => {
    const g = gate();
    const { daemon, model, boot, waitBoss } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1) yield* dispatchPatch(tools, sessionId);
      else if (roleId === 'boss') yield* okTurn(sessionId, 'noted');
      else {
        await g.wait;
        throw new Error('fatal worker boom');
      }
    });
    activeDaemon = daemon;

    const running = await boot();
    await daemon.deliver('alpha', 'boss', 'worker', 'urgent', 'deploy freeze is active');
    g.open();

    await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), WAIT);
    await waitBoss('Worker "worker" crashed');

    const task = running.taskDag!.get('task-1');
    expect(task?.status).toBe('failed');
    expect(task?.result).toContain('fatal worker boom');
    const bossNotices = model.seenPrompts.get('boss') ?? [];
    const crashNotice = bossNotices.find((m) => m.includes('Worker "worker" crashed'));
    expect(crashNotice).toContain('task-1');
    expect(crashNotice).toContain('deploy freeze is active');
  });
});
