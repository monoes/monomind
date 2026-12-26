/**
 * A turn refused by the model block list (shared/model-guard.ts) ends with
 * error code `model-blocked` and names the model in `filtered` (protocol §3.4).
 */
import { describe, expect, it } from 'vitest';
import { runAgentExec } from '../orgrt/agent-exec.js';
import type { AgentRunner } from '../orgrt/agent-runner.js';

async function refused(runtime: string, model: string) {
  const events: Record<string, unknown>[] = [];
  let ran = false;
  const runnerOverride: AgentRunner = {
    async *run() {
      ran = true;
      yield { type: 'result', subtype: 'success' };
    },
  };
  const code = await runAgentExec({
    runtime,
    model,
    prompt: 'do the thing',
    maxTurns: 5,
    toolTimeoutMs: 60_000,
    runnerOverride,
    emit: (ev) => events.push(ev),
  });
  return { code, events, ran };
}

describe('agent exec: a blocked model', () => {
  it.each([
    ['claude', 'claude-fable-5-1', {}],
    ['claude', 'fable', { resolved_id: 'claude-fable-5-1' }],
    ['codex', 'gpt-6-astra', {}],
  ])('%s %s → model-blocked, exit 2, the runner never runs', async (runtime, model, extra) => {
    const { code, events, ran } = await refused(runtime, model);
    expect(code).toBe(2);
    expect(ran).toBe(false);
    expect(events).toEqual([
      {
        v: 1,
        type: 'error',
        code: 'model-blocked',
        fatal: true,
        message: expect.stringContaining(`Model "${model}" is blocked`),
        filtered: [{ id: model, label: model, reason: 'blocked', ...extra }],
      },
      { v: 1, type: 'done', exit_code: 2 },
    ]);
  });
});
