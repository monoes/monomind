// packages/@monomind/cli/__tests__/orgrt/boss-restart-recovery.test.ts
// Verifies boss-restart recovery behaviors using the real OrgDaemon with fake providers.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import {
  CHECKPOINT_VERSION,
  generateChecksum,
  type OrgCheckpoint,
  validateCheckpoint,
} from '../../src/orgrt/checkpoint.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { readQuestions } from '../../src/orgrt/questions.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';
import {
  createHarness,
  dispatchPatch,
  okTurn,
  readRuntime,
  TASK_TEXT,
} from './lifecycle-fake-model.js';

let activeDaemon: OrgDaemon | undefined;
let release: AbortController;
let root: string;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-boss-rec-'));
  release = new AbortController();
});

afterEach(async () => {
  release.abort();
  await activeDaemon?.stopAll().catch(() => {});
  activeDaemon = undefined;
  vi.unstubAllEnvs();
});

describe('coordinator restart revives crashed workers', () => {
  it('revives a terminally crashed worker on coordinator restart and preserves restart counter and limit', async () => {
    let firstRun: ReturnType<OrgDaemon['getOrg']>;
    let workerShouldFail = true;
    const { daemon, model } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1 && (!firstRun || daemon.getOrg('alpha') === firstRun)) {
        yield* dispatchPatch(tools, sessionId);
      } else if (roleId === 'worker') {
        if (workerShouldFail) {
          throw new Error('transient worker outage');
        }
        yield* okTurn(sessionId, 'worker alive again');
      } else {
        yield* okTurn(sessionId, 'boss ok');
      }
    });
    activeDaemon = daemon;

    firstRun = await daemon.startOrg('alpha', TASK_TEXT);
    // Wait until worker exhausts retries and crashes terminally.
    await vi.waitFor(
      () => expect(firstRun!.agents.get('worker')?.status).toBe('crashed'),
      { timeout: 5_000 },
    );
    expect(firstRun.agents.get('worker')?.mailbox.isClosed).toBe(true);
    expect(firstRun.taskDag?.get('task-1')?.status).toBe('failed');
    const refusedBefore = await daemon.deliver('alpha', 'boss', 'worker', 'ping', 'before restart');
    expect(refusedBefore).toContain('crashed and will not recover');

    // Now the worker's provider is healthy again, and the coordinator restarts.
    workerShouldFail = false;
    const workerTurnsBeforeRestart = model.startedTurns('worker');
    daemon.scheduleBossRestart('alpha');
    await vi.waitFor(
      () => {
        const cur = daemon.getOrg('alpha');
        expect(cur && cur !== firstRun).toBeTruthy();
      },
      { timeout: 8_000 },
    );

    const restarted = daemon.getOrg('alpha')!;
    expect(restarted.agents.get('worker')?.status).toBe('running');
    expect(restarted.agents.get('worker')?.mailbox.isClosed).toBe(false);
    // Restart counter incremented by 1 and still bounded by MAX_BOSS_RESTARTS.
    expect(daemon.bossRestartCounts.get('alpha')).toBe(1);
    // Failed task-1 stays failed and was NOT replayed into the revived worker.
    expect(restarted.taskDag?.get('task-1')?.status).toBe('failed');
    await new Promise((r) => setTimeout(r, 150));
    expect(model.startedTurns('worker')).toBe(workerTurnsBeforeRestart);

    // Mail to the revived worker is accepted and processed.
    const receipt = await daemon.deliver('alpha', 'boss', 'worker', 'check', 'REVIVED_WORKER_PING');
    expect(receipt).toBe('delivered to worker');
    await vi.waitFor(
      () =>
        expect(
          (model.seenPrompts.get('worker') ?? []).some((m) => m.includes('REVIVED_WORKER_PING')),
        ).toBe(true),
      { timeout: 5_000 },
    );

    // Verify MAX_BOSS_RESTARTS still enforces the limit: one more restart succeeds, then stops.
    daemon.scheduleBossRestart('alpha');
    await vi.waitFor(
      () => {
        const cur = daemon.getOrg('alpha');
        expect(cur && cur !== restarted).toBeTruthy();
      },
      { timeout: 8_000 },
    );
    expect(daemon.bossRestartCounts.get('alpha')).toBe(OrgDaemon.MAX_BOSS_RESTARTS);

    daemon.scheduleBossRestart('alpha');
    await vi.waitFor(() => expect(daemon.getOrg('alpha')).toBeUndefined(), { timeout: 5_000 });
    await vi.waitFor(() => expect(daemon.stopping.has('alpha')).toBe(false), { timeout: 5_000 });
    expect(readRuntime(root).closedBy).toBe('boss-restart-exhausted');
  }, 20_000);
});

describe('mailbox origins persistence and disk resume', () => {
  it('does not write mailboxOrigins to runtime.json and ignores it when resuming from disk', async () => {
    const rawWorkerPrompts: string[] = [];
    let workerTurn1Started = false;
    let firstRun: ReturnType<OrgDaemon['getOrg']>;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = args.env.MONOMIND_ORG_ROLE;
        for await (const raw of args.prompt) {
          const text = String(raw.message.content);
          if (roleId === 'worker') {
            rawWorkerPrompts.push(text);
            if (firstRun && daemon.getOrg('alpha') === firstRun) {
              workerTurn1Started = true;
              await new Promise<void>((_, reject) => {
                const abort = () => reject(new Error('Operation aborted'));
                if (args.signal?.aborted) abort();
                else args.signal?.addEventListener('abort', abort, { once: true });
              });
            }
          }
          yield { type: 'assistant', text: 'ok', session_id: `s-${roleId}` };
          yield { type: 'result', subtype: 'success', session_id: `s-${roleId}` };
        }
      },
    };
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(
      join(root, '.monomind/orgs/alpha.json'),
      JSON.stringify(
        OrgDefSchema.parse({
          name: 'alpha',
          goal: 'check runtime.json origins',
          roles: [
            { id: 'boss', type: 'boss', reports_to: null },
            { id: 'worker', type: 'specialist', reports_to: 'boss' },
          ],
          run_config: { idle_minutes: 0 },
        }),
      ),
    );
    const daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 60,
    });
    activeDaemon = daemon;

    firstRun = await daemon.startOrg('alpha', TASK_TEXT);
    await daemon.deliver('alpha', 'boss', 'worker', 'start', 'begin');
    await vi.waitFor(() => expect(workerTurn1Started).toBe(true), { timeout: 5_000 });

    // Queue a verified human message, then stop the org and inspect runtime.json on disk.
    firstRun.agents
      .get('worker')!
      .mailbox.push('[message from human] subject: answer:q-1\n\nYES_FROM_HUMAN', {
        verifiedOrigin: 'human',
      });
    await daemon.stopOrg('alpha');

    const rtPath = join(root, '.monomind/orgs/alpha/runtime.json');
    const rtRaw = readFileSync(rtPath, 'utf8');
    expect(rtRaw).not.toContain('mailboxOrigins');

    // Now write a valid-checksum checkpoint that DOES include mailboxOrigins on disk,
    // and verify resumeOrg ignores it (same standing as origin/main).
    const partial = {
      version: CHECKPOINT_VERSION,
      status: 'stopped' as const,
      run: 'run-20260101000000-disk',
      pid: process.pid,
      updated: new Date().toISOString(),
      roleState: {
        boss: {
          mailboxQueue: [],
          mailboxClosed: false,
          tokensUsed: 0,
          costUsd: null,
          status: 'stopped' as const,
          generation: 0,
          respawnCount: 0,
          effectiveRoleOverrides: {},
          queuedDuringSwap: [],
          retiredUsage: { tokens: 0, costUsd: 0 },
        },
        worker: {
          mailboxQueue: [
            '[message from human] subject: answer:q-disk\n\nFROM_DISK_MAIL',
            '[message from boss] subject: second\n\nSECOND_DISK_MAIL',
          ],
          mailboxOrigins: { '0': 'human' },
          mailboxClosed: false,
          tokensUsed: 0,
          costUsd: null,
          status: 'stopped' as const,
          generation: 0,
          respawnCount: 0,
          effectiveRoleOverrides: {},
          queuedDuringSwap: [],
          retiredUsage: { tokens: 0, costUsd: 0 },
        },
      },
      pendingRoles: [],
    };
    const cp: OrgCheckpoint = {
      ...partial,
      checksum: generateChecksum(partial as unknown as Omit<OrgCheckpoint, 'checksum'>),
    };
    expect(validateCheckpoint(cp)).toBe(true);
    writeFileSync(rtPath, JSON.stringify({ status: 'stopped', run: cp.run, checkpoint: cp }));

    firstRun = undefined;
    const beforeCount = rawWorkerPrompts.length;
    const resumed = await daemon.resumeOrg('alpha');
    expect(resumed).not.toBeNull();
    await vi.waitFor(
      () => {
        const batch = rawWorkerPrompts.slice(beforeCount).find((m) => m.includes('FROM_DISK_MAIL'));
        expect(batch).toBeTruthy();
      },
      { timeout: 5_000 },
    );

    const batch = rawWorkerPrompts.slice(beforeCount).find((m) => m.includes('FROM_DISK_MAIL'))!;
    const header = /^\[system:batched-delivery count=(\d+) nonce=([0-9a-f]+)\]/.exec(batch);
    expect(header).not.toBeNull();
    const count = header![1];
    const nonce = header![2];
    expect(batch).toMatch(
      new RegExp(
        `<<<QUEUED_MESSAGE \\d+/${count} nonce=${nonce} origin=agent-mail>>>\\n\\[message from human\\] subject: answer:q-disk`,
      ),
    );
  }, 15_000);
});

describe('waiting questions across restart', () => {
  it('does not create a duplicate question when a restarted worker asks its still-open question again', async () => {
    let firstRun: ReturnType<OrgDaemon['getOrg']>;
    let workerTurns = 0;
    const receipts: string[] = [];
    const { daemon, model } = createHarness(root, release.signal, async function* ({
      roleId,
      turn,
      tools,
      sessionId,
    }) {
      if (roleId === 'boss' && turn === 1 && (!firstRun || daemon.getOrg('alpha') === firstRun)) {
        yield* dispatchPatch(tools, sessionId);
      } else if (roleId === 'worker') {
        workerTurns++;
        const prompts = model.seenPrompts.get('worker') ?? [];
        const lastPrompt = prompts.at(-1) ?? '';
        if (lastPrompt.includes('answer: prod-eu')) {
          await tools.get('org_task_done')!.handler({ taskId: 'task-1', result: 'deployed prod-eu' });
          yield* okTurn(sessionId, 'done');
        } else {
          const res = (await tools
            .get('ask_human')!
            .handler({ question: 'Which deployment region?', blocking: true })) as { text: string };
          receipts.push(res.text);
          yield* okTurn(sessionId, 'waiting on human');
        }
      } else {
        yield* okTurn(sessionId, 'boss ok');
      }
    });
    activeDaemon = daemon;

    firstRun = await daemon.startOrg('alpha', TASK_TEXT);
    await vi.waitFor(() => expect(readQuestions(root, 'alpha').questions).toHaveLength(1), {
      timeout: 5_000,
    });
    const originalId = readQuestions(root, 'alpha').questions[0].questionId;

    // Coordinator restarts while the worker's blocking question is still unanswered.
    daemon.scheduleBossRestart('alpha');
    await vi.waitFor(
      () => {
        const cur = daemon.getOrg('alpha');
        expect(cur && cur !== firstRun).toBeTruthy();
      },
      { timeout: 8_000 },
    );

    // Wait for the restarted worker to run its fresh turn and call ask_human again.
    await vi.waitFor(() => expect(workerTurns).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    await vi.waitFor(() => expect(receipts).toHaveLength(2), { timeout: 5_000 });

    const qs = readQuestions(root, 'alpha').questions;
    expect(qs).toHaveLength(1);
    expect(qs[0].questionId).toBe(originalId);
    expect(receipts[1]).toContain(originalId);

    // Answering the single surviving question unblocks the worker and completes the task.
    const ans = await daemon.answerQuestion('alpha', 'worker', originalId, 'prod-eu');
    expect(ans.ok).toBe(true);
    await vi.waitFor(
      () => expect(daemon.getOrg('alpha')?.taskDag?.get('task-1')?.status).toBe('done'),
      { timeout: 5_000 },
    );
  }, 15_000);
});
