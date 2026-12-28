import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { runAgentExec } from '../orgrt/agent-exec.js';
import { UsageTracker } from '../orgrt/agent-exec-bridge.js';
import type { AgentMessage, AgentRunner } from '../orgrt/agent-runner.js';

function scriptedRunner(messages: AgentMessage[]): AgentRunner {
  return {
    async *run() {
      for (const m of messages) yield m;
    },
  };
}

describe('agent exec cache token accounting', () => {
  it('computes cumulative-to-delta cache token counts in UsageTracker', () => {
    const tracker = new UsageTracker();
    const d1 = tracker.delta({
      type: 'result',
      session_id: 's1',
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 500,
      cost_usd: 0.01,
    });
    expect(d1).toEqual({
      in: 100,
      out: 20,
      cacheRead: 4000,
      cacheCreation: 500,
      usd: 0.01,
    });

    const d2 = tracker.delta({
      type: 'result',
      session_id: 's1',
      input_tokens: 150,
      output_tokens: 50,
      cache_read_input_tokens: 6500,
      cache_creation_input_tokens: 700,
      cost_usd: 0.02,
    });
    expect(d2).toEqual({
      in: 50,
      out: 30,
      cacheRead: 2500,
      cacheCreation: 200,
      usd: 0.01,
    });
    expect(tracker.total).toEqual({
      in: 150,
      out: 50,
      cacheRead: 6500,
      cacheCreation: 700,
      usd: 0.02,
    });
  });

  it('emits optional cache_read_tokens and cache_creation_tokens on usage and result events', async () => {
    const events: Record<string, unknown>[] = [];
    const code = await runAgentExec({
      runtime: 'claude',
      prompt: 'test cache tokens',
      maxTurns: 5,
      toolTimeoutMs: 60_000,
      stdin: new PassThrough(),
      emit: (ev) => events.push(ev),
      runnerOverride: scriptedRunner([
        { type: 'assistant', session_id: 's1', text: 'Done.' },
        {
          type: 'result',
          session_id: 's1',
          subtype: 'success',
          is_error: false,
          input_tokens: 120,
          output_tokens: 30,
          cache_read_input_tokens: 9000,
          cache_creation_input_tokens: 1200,
          cost_usd: 0.025,
        },
      ]),
    });

    expect(code).toBe(0);
    const usage = events.find((e) => e.type === 'usage');
    const result = events.find((e) => e.type === 'result');

    expect(usage).toMatchObject({
      input_tokens: 120,
      output_tokens: 30,
      cache_read_tokens: 9000,
      cache_creation_tokens: 1200,
      cost_usd: 0.025,
    });
    expect(result).toMatchObject({
      input_tokens: 120,
      output_tokens: 30,
      cache_read_tokens: 9000,
      cache_creation_tokens: 1200,
      cost_usd: 0.025,
    });
  });

  it('omits cache token fields when the runner reports none', async () => {
    const events: Record<string, unknown>[] = [];
    const code = await runAgentExec({
      runtime: 'claude',
      prompt: 'no cache tokens',
      maxTurns: 5,
      toolTimeoutMs: 60_000,
      stdin: new PassThrough(),
      emit: (ev) => events.push(ev),
      runnerOverride: scriptedRunner([
        {
          type: 'result',
          session_id: 's1',
          subtype: 'success',
          is_error: false,
          input_tokens: 10,
          output_tokens: 5,
          cost_usd: 0.001,
        },
      ]),
    });

    expect(code).toBe(0);
    const usage = events.find((e) => e.type === 'usage')!;
    const result = events.find((e) => e.type === 'result')!;
    expect('cache_read_tokens' in usage).toBe(false);
    expect('cache_creation_tokens' in usage).toBe(false);
    expect('cache_read_tokens' in result).toBe(false);
    expect('cache_creation_tokens' in result).toBe(false);
  });
});
