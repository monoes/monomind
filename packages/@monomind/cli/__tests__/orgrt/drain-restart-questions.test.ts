// packages/@monomind/cli/__tests__/orgrt/drain-restart-questions.test.ts
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { OrgDaemon } from '../../src/orgrt/daemon.js';
import { createHarness, dispatchPatch, okTurn, waitAbort } from './lifecycle-fake-model.js';

let root: string;
let activeDaemon: OrgDaemon | undefined;
let release: AbortController;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-r3-'));
  release = new AbortController();
});

afterEach(async () => {
  release.abort();
  await activeDaemon?.stopAll().catch(() => {});
  activeDaemon = undefined;
  vi.unstubAllEnvs();
});

describe('review 3 regressions', () => {
  it('delivers CANCELLED notice to replacement when a task is cancelled during mid-run respawn drain', async () => {
    let dispatched = false;
    let workerTurns = 0;
    const h = createHarness(
      root,
      release.signal,
      async function* ({ roleId, tools, signal, sessionId }) {
        if (roleId === 'boss' && !dispatched) {
          dispatched = true;
          yield* dispatchPatch(tools, sessionId);
        } else if (roleId === 'worker' && workerTurns++ === 0) {
          await waitAbort(signal, release.signal);
        } else {
          yield* okTurn(sessionId, 'ok');
        }
      },
      {
        runConfig: {
          session_scope: 'task',
          max_role_respawns: 2,
          respawn_start_timeout_ms: 300,
          respawn_drain_timeout_ms: 5_000,
        },
      },
    );
    activeDaemon = h.daemon;
    await h.boot();
    await vi.waitFor(() => expect(workerTurns).toBe(1), { timeout: 5_000 });

    const respawnPromise = h.daemon.respawnRole('alpha', 'boss', {
      roleId: 'worker',
      reason: 'stuck',
      briefing: 'take over',
    });
    await new Promise((r) => setTimeout(r, 100));
    h.daemon.dagCancelTask('alpha', 'boss', 'task-1', 'not needed');
    await respawnPromise;

    await vi.waitFor(
      () => {
        const replacementPrompts = (h.model.seenPrompts.get('worker') ?? []).slice(1);
        expect(replacementPrompts.some((m) => m.includes('CANCELLED'))).toBe(true);
      },
      { timeout: 5_000 },
    );
  }, 20_000);
});
