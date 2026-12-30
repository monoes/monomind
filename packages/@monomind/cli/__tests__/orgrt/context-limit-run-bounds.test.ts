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
  it.each(['task', 'role'] as const)(
    'does not count the re-sent context-limit note as progress and stops deterministic overflow (%s scope)',
    async (scope) => {
      writeOrg({}, { session_scope: scope });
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
              yield {
                type: 'result',
                session_id: 'sb',
                subtype: 'success',
                input_tokens: 1,
                output_tokens: 1,
              };
              continue;
            }
            if (
              !text.includes('deterministic-overflow') &&
              (text.includes('short-note') || text.includes(CONTEXT_LIMIT_NOTE_PREFIX))
            ) {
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
    },
  );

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
            yield {
              type: 'result',
              session_id: 'sb',
              subtype: 'success',
              input_tokens: 1,
              output_tokens: 1,
            };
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

    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [10, 10, 10, 10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');
    await daemon.deliver('alpha', 'boss', 'worker', 'warmup', 'initial-boot');
    await vi.waitFor(() => expect(completedWorkerTurns).toBe(1), { timeout: 3_000 });
    expect(workerStarts).toBe(1);

    for (let round = 1; round <= 3; round++) {
      const beforeStarts = workerStarts;
      const beforeCompleted = completedWorkerTurns;
      shouldOverflowNext = true;
      await daemon.deliver('alpha', 'boss', 'worker', `ov-${round}`, `trigger-${round}`);
      await vi.waitFor(
        () => {
          expect(workerStarts).toBe(beforeStarts + 1);
          expect(completedWorkerTurns).toBe(beforeCompleted + 1);
        },
        { timeout: 3_000,
        },
      );
      const refused = JSON.parse(
        await dagCompleteTask(daemon, 'alpha', 'worker', 'task-nonexistent', 'nope'),
      );
      expect(refused.error).toBeDefined();
      await daemon.deliver('alpha', 'boss', 'worker', `new-${round}`, `fresh-mail-${round}`);
      await vi.waitFor(() => expect(completedWorkerTurns).toBe(beforeCompleted + 2), {
        timeout: 3_000,
      });
    }

    expect(running.agents.get('worker')?.status).toBe('running');
    expect(workerStarts).toBe(4);

    shouldOverflowNext = true;
    await daemon.deliver('alpha', 'boss', 'worker', 'ov-4', 'trigger-4');
    await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), {
      timeout: 3_000,
    });
    expect(workerStarts).toBe(4);
    expect(running.agents.get('worker')?.error).toMatch(/3.*restart|without.*task/i);
  });

  it('keeps the role running across ten context-limit overflows with an accepted finished task between them', async () => {
    writeOrg();
    let shouldOverflowNext = false;
    let workerStarts = 0;
    let workerOverflows = 0;
    let completedWorkerTurns = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        if (roleId === 'worker') workerStarts++;
        for await (const _raw of args.prompt) {
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sb', text: 'ok' };
            yield {
              type: 'result',
              session_id: 'sb',
              subtype: 'success',
              input_tokens: 1,
              output_tokens: 1,
            };
            continue;
          }
          if (shouldOverflowNext) {
            shouldOverflowNext = false;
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
      crashBackoffsMs: [10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');

    for (let round = 1; round <= 10; round++) {
      const beforeDispatchTurns = completedWorkerTurns;
      const t = JSON.parse(
        dagCreateTask(daemon, 'alpha', 'boss', `task-${round}`, 'worker', [], undefined, 'brief'),
      );
      await vi.waitFor(() => expect(completedWorkerTurns).toBe(beforeDispatchTurns + 1), {
        timeout: 3_000,
      });

      const beforeStarts = workerStarts;
      const beforeCompleted = completedWorkerTurns;
      shouldOverflowNext = true;
      await daemon.deliver('alpha', 'boss', 'worker', `work-${round}`, `step-${round}`);
      await vi.waitFor(
        () => {
          expect(workerStarts).toBe(beforeStarts + 1);
          expect(completedWorkerTurns).toBe(beforeCompleted + 1);
        },
        { timeout: 3_000 },
      );

      const done = JSON.parse(await dagCompleteTask(daemon, 'alpha', 'worker', t.id, 'completed'));
      expect(done.done).toBe(t.id);
      expect(running.agents.get('worker')?.status).toBe('running');
    }

    expect(workerOverflows).toBe(10);
    expect(workerStarts).toBe(11);
    expect(running.agents.get('worker')?.status).toBe('running');
  });

  it('keeps the normal retry cap for non-context-limit errors even when org_task_done is accepted between them', async () => {
    writeOrg();
    let shouldFailNext = false;
    let workerStarts = 0;
    let completedWorkerTurns = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        if (roleId === 'worker') workerStarts++;
        for await (const _raw of args.prompt) {
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sb', text: 'ok' };
            yield {
              type: 'result',
              session_id: 'sb',
              subtype: 'success',
              input_tokens: 1,
              output_tokens: 1,
            };
            continue;
          }
          if (shouldFailNext) {
            shouldFailNext = false;
            throw new Error('API Error: 500 internal server error');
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
      crashBackoffsMs: [10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');

    for (let round = 1; round <= 3; round++) {
      const beforeDispatchTurns = completedWorkerTurns;
      const t = JSON.parse(
        dagCreateTask(daemon, 'alpha', 'boss', `task-${round}`, 'worker', [], undefined, 'brief'),
      );
      await vi.waitFor(() => expect(completedWorkerTurns).toBe(beforeDispatchTurns + 1), {
        timeout: 3_000,
      });

      const beforeStarts = workerStarts;
      shouldFailNext = true;
      await daemon.deliver('alpha', 'boss', 'worker', `err-${round}`, `step-${round}`);
      await vi.waitFor(() => expect(workerStarts).toBe(beforeStarts + 1), { timeout: 3_000 });

      const beforePing = completedWorkerTurns;
      await daemon.deliver('alpha', 'boss', 'worker', `ok-${round}`, `resume-${round}`);
      await vi.waitFor(() => expect(completedWorkerTurns).toBe(beforePing + 1), { timeout: 3_000 });

      const done = JSON.parse(await dagCompleteTask(daemon, 'alpha', 'worker', t.id, 'completed'));
      expect(done.done).toBe(t.id);
    }

    expect(workerStarts).toBe(4);
    shouldFailNext = true;
    await daemon.deliver('alpha', 'boss', 'worker', 'err-4', 'step-4');
    await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), {
      timeout: 3_000,
    });
    expect(workerStarts).toBe(4);
    expect(running.agents.get('worker')?.error).toContain('500 internal server error');
  });
});
