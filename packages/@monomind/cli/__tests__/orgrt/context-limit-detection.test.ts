// packages/@monomind/cli/__tests__/orgrt/context-limit-detection.test.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { CONTEXT_LIMIT_RE } from '../../src/orgrt/context-limit.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';

let root: string;
let daemon: OrgDaemon | undefined;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-ctx-limit-'));
  const base = { budget_usd: 5, policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] } };
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/alpha.json'),
    JSON.stringify({
      name: 'alpha',
      goal: 'test context limit handling',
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

describe('context-limit detection and fresh-session recovery', () => {
  it('does not restart when the boss writes context-limit phrases in a successful turn, even with zero reported usage', async () => {
    let turns = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const _raw of args.prompt) {
          turns++;
          yield {
            type: 'assistant',
            session_id: 'sess-boss-ok',
            text: 'Watch the context window limit and context size; prompt is too long if we inline binaries.',
          };
          yield {
            type: 'result',
            session_id: 'sess-boss-ok',
            subtype: 'success',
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
      bossRestartBackoffMs: [20, 20],
    });
    const startSpy = vi.spyOn(daemon, 'startOrg');
    const restartSpy = vi.spyOn(daemon, 'scheduleBossRestart');
    const running = await daemon.startOrg('alpha');
    await vi.waitFor(() => expect(turns).toBe(1), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 80));

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(restartSpy).not.toHaveBeenCalled();
    expect(running.busEvents().filter((e) => e.reason === 'boss-context-limit')).toHaveLength(0);
  });

  it('emits exactly one boss-context-limit and schedules one restart on an error result "Prompt is too long"', async () => {
    const seenResumes: (string | undefined)[] = [];
    let callCount = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        seenResumes.push(args.resume);
        const call = ++callCount;
        for await (const _raw of args.prompt) {
          if (call === 1) {
            yield {
              type: 'result',
              session_id: 'sess-boss-oversized',
              subtype: 'success',
              is_error: true,
              text: 'Prompt is too long',
              input_tokens: 0,
              output_tokens: 0,
            };
          } else {
            yield { type: 'assistant', session_id: 'sess-boss-fresh', text: 'recovered' };
            yield {
              type: 'result',
              session_id: 'sess-boss-fresh',
              subtype: 'success',
              input_tokens: 4,
              output_tokens: 4,
            };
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
      bossRestartBackoffMs: [60, 60],
    });
    const restartSpy = vi.spyOn(daemon, 'scheduleBossRestart');
    const first = await daemon.startOrg('alpha');
    await vi.waitFor(
      () => {
        const cur = daemon!.getOrg('alpha');
        expect(cur && cur.run !== first.run).toBe(true);
        expect(callCount).toBeGreaterThanOrEqual(2);
      },
      { timeout: 5_000 },
    );

    expect(first.busEvents().filter((e) => e.reason === 'boss-context-limit')).toHaveLength(1);
    expect(first.busEvents().filter((e) => e.reason === 'boss-restart')).toHaveLength(1);
    expect(restartSpy).toHaveBeenCalledTimes(1);
    expect(seenResumes).toEqual([undefined, undefined]);
  });

  it('starts a fresh session instead of resuming the oversized session when a worker hits a context-limit error', async () => {
    const workerResumes: (string | undefined)[] = [];
    let workerAttempts = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        if (roleId === 'worker') workerResumes.push(args.resume);
        for await (const _raw of args.prompt) {
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sess-boss', text: 'ready' };
            yield { type: 'result', session_id: 'sess-boss', subtype: 'success', input_tokens: 2, output_tokens: 2 };
            continue;
          }
          workerAttempts++;
          if (workerAttempts === 1) {
            yield { type: 'assistant', session_id: 'sess-worker-big', text: 'loaded big context' };
            yield { type: 'result', session_id: 'sess-worker-big', subtype: 'success', input_tokens: 10, output_tokens: 10 };
          } else if (workerAttempts === 2) {
            yield {
              type: 'result',
              session_id: 'sess-worker-big',
              subtype: 'success',
              is_error: true,
              text: 'Prompt is too long',
              input_tokens: 0,
              output_tokens: 0,
            };
          } else {
            yield { type: 'assistant', session_id: 'sess-worker-fresh', text: 'done in fresh session' };
            yield { type: 'result', session_id: 'sess-worker-fresh', subtype: 'success', input_tokens: 3, output_tokens: 3 };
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
    await daemon.deliver('alpha', 'boss', 'worker', 'step-1', 'load context');
    await vi.waitFor(() => expect(running.agents.get('worker')?.sessionId).toBe('sess-worker-big'), {
      timeout: 5_000,
    });
    await daemon.deliver('alpha', 'boss', 'worker', 'step-2', 'overflow turn');
    await vi.waitFor(
      () => expect(running.agents.get('worker')?.sessionId).toBe('sess-worker-fresh'),
      { timeout: 5_000 },
    );

    expect(workerResumes).toEqual([undefined, undefined]);
    expect(running.agents.get('worker')?.status).toBe('running');
  });

  it('detects context overflow when the error text arrived in the turn assistant message before an error subtype result', async () => {
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const _raw of args.prompt) {
          yield { type: 'assistant', session_id: 'sess-b', text: 'Prompt is too long' };
          yield {
            type: 'result',
            session_id: 'sess-b',
            subtype: 'error_during_execution',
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
      bossRestartBackoffMs: [5_000, 5_000],
    });
    const restartSpy = vi.spyOn(daemon, 'scheduleBossRestart');
    const running = await daemon.startOrg('alpha');
    await vi.waitFor(
      () =>
        expect(running.busEvents().filter((e) => e.reason === 'boss-context-limit')).toHaveLength(1),
      { timeout: 5_000 },
    );
    expect(restartSpy).toHaveBeenCalledTimes(1);
  });

  const PROVIDER_OVERFLOW_WORDINGS = [
    'context_length_exceeded',
    'context_window_exceeded',
    'model_context_window_exceeded',
    'ContextWindowExceededError: prompt exceeds model window',
    'Prompt is too long',
    'prompt_too_long',
    'Input is too long for requested model.',
    'input_too_long',
    'The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).',
    'Invalid request: Your request exceeded model token limit: 131072',
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.",
    'Your input exceeds the context window of this model.',
    'input length and max_tokens exceed context limit: 188000 + 32000 > 200000',
    'token_limit_exceeded',
    'too many tokens in prompt',
  ];

  it.each(PROVIDER_OVERFLOW_WORDINGS)('CONTEXT_LIMIT_RE matches provider wording: %s', (wording) => {
    expect(CONTEXT_LIMIT_RE.test(wording)).toBe(true);
  });

  it('does not confuse per-minute token rate limits with context-window limits', () => {
    expect(CONTEXT_LIMIT_RE.test('Rate limit exceeded: 40000 tokens per minute')).toBe(false);
  });

  it('does not treat context window usage percentages or static sizes as context overflows', () => {
    expect(CONTEXT_LIMIT_RE.test('context window usage: 12%')).toBe(false);
    expect(CONTEXT_LIMIT_RE.test('context window: 24,000 / 200,000 tokens (12%)')).toBe(false);
    expect(CONTEXT_LIMIT_RE.test('model context length: 200000')).toBe(false);
    expect(CONTEXT_LIMIT_RE.test('context size: 16k')).toBe(false);
    expect(CONTEXT_LIMIT_RE.test('The model has reached its context window limit.')).toBe(true);
  });

  it('does not trigger boss-context-limit when an error result mentions context window usage: 12%', async () => {
    let calls = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const call = ++calls;
        for await (const _raw of args.prompt) {
          if (call === 1) {
            yield {
              type: 'result',
              session_id: 'sess-err-usage',
              subtype: 'error_during_execution',
              is_error: true,
              text: 'tool execution failed (context window usage: 12%)',
              input_tokens: 4,
              output_tokens: 2,
            };
          } else {
            yield { type: 'assistant', session_id: 'sess-err-usage', text: 'ok' };
            yield {
              type: 'result',
              session_id: 'sess-err-usage',
              subtype: 'success',
              input_tokens: 4,
              output_tokens: 4,
            };
          }
        }
      },
    };
    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      bossRestartBackoffMs: [5_000, 5_000],
    });
    const restartSpy = vi.spyOn(daemon, 'scheduleBossRestart');
    const running = await daemon.startOrg('alpha');
    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 80));

    expect(restartSpy).not.toHaveBeenCalled();
    expect(running.busEvents().filter((e) => e.reason === 'boss-context-limit')).toHaveLength(0);
  });

  it('triggers context-limit recovery on context_length_exceeded only on error results, never on normal success turns', async () => {
    let phase: 'ok' | 'err' = 'ok';
    let turns = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const _raw of args.prompt) {
          turns++;
          if (phase === 'ok') {
            yield {
              type: 'assistant',
              session_id: 'sess-ok',
              text: PROVIDER_OVERFLOW_WORDINGS.join(' | '),
            };
            yield {
              type: 'result',
              session_id: 'sess-ok',
              subtype: 'success',
              input_tokens: 5,
              output_tokens: 5,
            };
          } else {
            yield {
              type: 'result',
              session_id: 'sess-err',
              subtype: 'error_during_execution',
              is_error: true,
              text: 'Error: context_length_exceeded',
              input_tokens: 0,
              output_tokens: 0,
            };
          }
        }
      },
    };
    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      bossRestartBackoffMs: [5_000, 5_000],
    });
    const restartSpy = vi.spyOn(daemon, 'scheduleBossRestart');
    const running = await daemon.startOrg('alpha');
    await vi.waitFor(() => expect(turns).toBe(1), { timeout: 5_000 });
    expect(restartSpy).not.toHaveBeenCalled();
    expect(running.busEvents().filter((e) => e.reason === 'boss-context-limit')).toHaveLength(0);

    phase = 'err';
    running.agents.get('boss')!.mailbox.push('trigger real context_length_exceeded error');
    await vi.waitFor(
      () =>
        expect(running.busEvents().filter((e) => e.reason === 'boss-context-limit')).toHaveLength(1),
      { timeout: 5_000 },
    );
    expect(restartSpy).toHaveBeenCalledTimes(1);
  });
});
