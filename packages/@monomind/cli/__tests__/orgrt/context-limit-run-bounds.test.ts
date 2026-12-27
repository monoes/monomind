// packages/@monomind/cli/__tests__/orgrt/context-limit-run-bounds.test.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { CONTEXT_LIMIT_NOTE_PREFIX } from '../../src/orgrt/context-limit.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { dagCompleteTask, dagCreateTask } from '../../src/orgrt/decisions.js';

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
      goal: 'test context-limit run bounds',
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
  root = mkdtempSync(join(tmpdir(), 'orgrt-ctx-bounds-'));
});

afterEach(async () => {
  await daemon?.stopAll().catch(() => {});
  daemon = undefined;
  vi.unstubAllEnvs();
});

describe('role-run context-overflow counter, reset rules, and retry caps', () => {
  it('does not count the re-sent context-limit note as progress and crashes in a small fixed number of starts', async () => {
    writeOrg({}, { session_scope: 'task' });
    let workerStarts = 0;
    let workerOverflows = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        if (roleId === 'worker') workerStarts++;
        for await (const raw of args.prompt) {
          const text = raw.message.content;
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sb', text: 'ok' };
            yield { type: 'result', session_id: 'sb', subtype: 'success', input_tokens: 1, output_tokens: 1 };
            continue;
          }
          if (text.includes('short-note') || text.includes(CONTEXT_LIMIT_NOTE_PREFIX)) {
            yield { type: 'assistant', session_id: `sw-${workerStarts}`, text: 'noted' };
            yield {
              type: 'result',
              session_id: `sw-${workerStarts}`,
              subtype: 'success',
              input_tokens: 2,
              output_tokens: 2,
            };
            continue;
          }
          workerOverflows++;
          yield {
            type: 'result',
            session_id: `sw-${workerStarts}`,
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
      crashBackoffsMs: [10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');
    await daemon.deliver('alpha', 'boss', 'worker', 'note', 'short-note');
    await daemon.deliver('alpha', 'boss', 'worker', 'work', 'deterministic-overflow');

    await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), {
      timeout: 2_000,
    });
    expect(workerOverflows).toBe(2);
    expect(workerStarts).toBe(2);
    expect(running.agents.get('worker')?.error).toMatch(/without progress|twice/i);
  });

  it('resets after one overflow on completed new mail, but hard-caps at 3 context-limit restarts without a finished task', async () => {
    writeOrg();
    let shouldOverflowNext = false;
    let workerStarts = 0;
    let completedWorkerTurns = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        if (roleId === 'worker') workerStarts++;
        for await (const _raw of args.prompt) {
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sb', text: 'ok' };
            yield { type: 'result', session_id: 'sb', subtype: 'success', input_tokens: 1, output_tokens: 1 };
            continue;
          }
          if (shouldOverflowNext) {
            shouldOverflowNext = false;
            yield {
              type: 'result',
              session_id: `sw-${workerStarts}`,
              subtype: 'success',
              is_error: true,
              text: 'Prompt is too long',
              input_tokens: 0,
              output_tokens: 0,
            };
            continue;
          }
          completedWorkerTurns++;
          yield { type: 'assistant', session_id: `sw-${workerStarts}`, text: 'done turn' };
          yield {
            type: 'result',
            session_id: `sw-${workerStarts}`,
            subtype: 'success',
            input_tokens: 3,
            output_tokens: 3,
          };
        }
      },
    };

    // Give crashBackoffsMs 6 slots so only the 3-restart context-limit cap stops the 4th overflow.
    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [10, 10, 10, 10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');
    // Spawn worker lazily first so workerStarts === 1 before the overflow rounds
    await daemon.deliver('alpha', 'boss', 'worker', 'warmup', 'initial-boot');
    await vi.waitFor(() => expect(completedWorkerTurns).toBe(1), { timeout: 3_000 });
    expect(workerStarts).toBe(1);

    for (let round = 1; round <= 3; round++) {
      const beforeStarts = workerStarts;
      const beforeCompleted = completedWorkerTurns;
      shouldOverflowNext = true;
      await daemon.deliver('alpha', 'boss', 'worker', `ov-${round}`, `trigger-${round}`);
      // Recovery turn runs the re-sent assignment (does NOT reset counter yet)
      await vi.waitFor(
        () => {
          expect(workerStarts).toBe(beforeStarts + 1);
          expect(completedWorkerTurns).toBe(beforeCompleted + 1);
        },
        { timeout: 3_000 },
      );
      // Send genuinely new mail and let its turn complete -> resets single-overflow counter
      await daemon.deliver('alpha', 'boss', 'worker', `new-${round}`, `fresh-mail-${round}`);
      await vi.waitFor(() => expect(completedWorkerTurns).toBe(beforeCompleted + 2), {
        timeout: 3_000,
      });
    }

    expect(running.agents.get('worker')?.status).toBe('running');
    expect(workerStarts).toBe(4); // 1 initial + 3 context-limit restarts

    // 4th overflow without any finished task must hit the 3-restart hard cap and crash
    shouldOverflowNext = true;
    await daemon.deliver('alpha', 'boss', 'worker', 'ov-4', 'trigger-4');
    await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), {
      timeout: 3_000,
    });
    expect(workerStarts).toBe(4);
    expect(running.agents.get('worker')?.error).toMatch(/3.*restart|without.*task/i);
  });

  it('resets the unfinished-task cap when org_task_done is accepted while still counting toward the normal retry cap', async () => {
    writeOrg();
    let shouldOverflowNext = false;
    let workerStarts = 0;
    let completedWorkerTurns = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        if (roleId === 'worker') workerStarts++;
        for await (const _raw of args.prompt) {
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sb', text: 'ok' };
            yield { type: 'result', session_id: 'sb', subtype: 'success', input_tokens: 1, output_tokens: 1 };
            continue;
          }
          if (shouldOverflowNext) {
            shouldOverflowNext = false;
            yield {
              type: 'result',
              session_id: `sw-${workerStarts}`,
              subtype: 'success',
              is_error: true,
              text: 'Prompt is too long',
              input_tokens: 0,
              output_tokens: 0,
            };
            continue;
          }
          completedWorkerTurns++;
          yield { type: 'assistant', session_id: `sw-${workerStarts}`, text: 'ok' };
          yield {
            type: 'result',
            session_id: `sw-${workerStarts}`,
            subtype: 'success',
            input_tokens: 2,
            output_tokens: 2,
          };
        }
      },
    };

    // Normal retry cap of 3 (as on origin/main: [1000, 5000, 15000])
    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');

    for (let round = 1; round <= 3; round++) {
      const t = JSON.parse(
        dagCreateTask(daemon, 'alpha', 'boss', `task-${round}`, 'worker', [], undefined, 'brief'),
      );
      await vi.waitFor(() => expect(completedWorkerTurns).toBeGreaterThanOrEqual(round * 2 - 1), {
        timeout: 3_000,
      });
      const beforeStarts = workerStarts;
      const beforeCompleted = completedWorkerTurns;
      shouldOverflowNext = true;
      await daemon.deliver('alpha', 'boss', 'worker', `work-${round}`, `step-${round}`);
      await vi.waitFor(() => {
        expect(workerStarts).toBe(beforeStarts + 1);
        expect(completedWorkerTurns).toBe(beforeCompleted + 1);
      }, { timeout: 3_000 });
      // Finishing the task resets both overflow counters
      const done = JSON.parse(dagCompleteTask(daemon, 'alpha', 'worker', t.id, 'completed'));
      expect(done.done).toBe(t.id);
    }

    // Even with tasks finished, 3 restarts have used all 3 crashBackoffsMs retries (origin/main cap)
    shouldOverflowNext = true;
    await daemon.deliver('alpha', 'boss', 'worker', 'work-4', 'step-4');
    await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), {
      timeout: 3_000,
    });
    expect(workerStarts).toBe(4);
  });

  it('allows a 4th context-limit restart under a larger retry cap once org_task_done is accepted (but not when refused)', async () => {
    writeOrg();
    let shouldOverflowNext = false;
    let workerStarts = 0;
    let completedWorkerTurns = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        if (roleId === 'worker') workerStarts++;
        for await (const _raw of args.prompt) {
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sb', text: 'ok' };
            yield { type: 'result', session_id: 'sb', subtype: 'success', input_tokens: 1, output_tokens: 1 };
            continue;
          }
          if (shouldOverflowNext) {
            shouldOverflowNext = false;
            yield {
              type: 'result',
              session_id: `sw-${workerStarts}`,
              subtype: 'success',
              is_error: true,
              text: 'Prompt is too long',
              input_tokens: 0,
              output_tokens: 0,
            };
            continue;
          }
          completedWorkerTurns++;
          yield { type: 'assistant', session_id: `sw-${workerStarts}`, text: 'ok' };
          yield {
            type: 'result',
            session_id: `sw-${workerStarts}`,
            subtype: 'success',
            input_tokens: 2,
            output_tokens: 2,
          };
        }
      },
    };

    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [10, 10, 10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');
    const t = JSON.parse(
      dagCreateTask(daemon, 'alpha', 'boss', 'ship feature', 'worker', [], undefined, 'brief'),
    );
    await vi.waitFor(() => expect(completedWorkerTurns).toBe(1), { timeout: 3_000 });

    // 3 restarts separated by new mail, plus a refused org_task_done
    for (let round = 1; round <= 3; round++) {
      const beforeStarts = workerStarts;
      const beforeCompleted = completedWorkerTurns;
      shouldOverflowNext = true;
      await daemon.deliver('alpha', 'boss', 'worker', `ov-${round}`, `step-${round}`);
      await vi.waitFor(
        () => {
          expect(workerStarts).toBe(beforeStarts + 1);
          expect(completedWorkerTurns).toBe(beforeCompleted + 1);
        },
        { timeout: 3_000 },
      );
      const refused = JSON.parse(dagCompleteTask(daemon, 'alpha', 'worker', 'task-nonexistent', 'nope'));
      expect(refused.error).toBeDefined();
      await daemon.deliver('alpha', 'boss', 'worker', `fresh-${round}`, `mail-${round}`);
      await vi.waitFor(() => expect(completedWorkerTurns).toBe(beforeCompleted + 2), {
        timeout: 3_000,
      });
    }

    // Now accept org_task_done for the real task -> resets unfinished-task restart count
    const accepted = JSON.parse(dagCompleteTask(daemon, 'alpha', 'worker', t.id, 'shipped'));
    expect(accepted.done).toBe(t.id);

    const before4 = workerStarts;
    shouldOverflowNext = true;
    await daemon.deliver('alpha', 'boss', 'worker', 'ov-4', 'step-4');
    await vi.waitFor(() => expect(workerStarts).toBe(before4 + 1), { timeout: 3_000 });
    expect(running.agents.get('worker')?.status).toBe('running');
  });
});
