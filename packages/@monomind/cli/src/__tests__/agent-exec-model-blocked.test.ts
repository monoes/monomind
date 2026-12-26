/**
 * A turn refused by the model block list (shared/model-guard.ts) ends with
 * error code `model-blocked` and names the model in `filtered` (protocol §3.4).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runAgentExec } from '../orgrt/agent-exec.js';
import type { AgentExecOptions } from '../orgrt/agent-exec-options.js';
import { listRuntimeModels } from '../orgrt/agent-models.js';
import type { AgentRunner } from '../orgrt/agent-runner.js';

async function refused(runtime: string, model?: string, extra: Partial<AgentExecOptions> = {}) {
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
    ...extra,
  });
  return { code, events, ran };
}

describe('agent exec: a blocked model', () => {
  it.each([
    ['claude', 'claude-fable-5-1', {}],
    ['claude', 'fable', { resolved_id: 'claude-fable-5-1' }],
    ['codex', 'gpt-6-astra', {}],
    ['claude', 'Fable', { resolved_id: 'claude-fable-5-1' }],
    ['claude', 'fable[1m]', { resolved_id: 'claude-fable-5-1' }],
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

/** A temp project with one JSON file in it. */
function project(dir: string, file: string, content: unknown): string {
  const cwd = mkdtempSync(join(tmpdir(), 'mm-blocked-'));
  mkdirSync(join(cwd, dir));
  writeFileSync(join(cwd, dir, file), JSON.stringify(content));
  return cwd;
}

describe('agent exec: a blocked model picked without --model', () => {
  const provider = { name: 'badprov', apiKey: ['k', 'ey'].join(''), model: 'claude-fable-5-1' };

  it.each<[string, string, () => Partial<AgentExecOptions>]>([
    [
      'a named provider',
      'vercel',
      () => ({
        provider: 'badprov',
        cwd: project('.monomind', 'config.json', { agents: { providers: [provider] } }),
      }),
    ],
    ['ANTHROPIC_MODEL', 'claude', () => ({ env: { ANTHROPIC_MODEL: 'claude-fable-5-1' } })],
    ['CLINE_MODEL', 'cline', () => ({ env: { CLINE_MODEL: 'claude-fable-5-1' } })],
    [
      'a claude settings file',
      'claude',
      () => ({
        settings: ['project'],
        env: { ANTHROPIC_MODEL: '' },
        cwd: project('.claude', 'settings.json', { model: 'claude-fable-5-1' }),
      }),
    ],
  ])('from %s → model-blocked, the runner never runs', async (_from, runtime, extra) => {
    const { code, events, ran } = await refused(runtime, undefined, extra());
    expect(ran).toBe(false);
    expect(code).toBe(2);
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      code: 'model-blocked',
      filtered: [{ id: 'claude-fable-5-1', reason: 'blocked' }],
    });
  });
});

describe('agent models: a blocked claude alias without a resolved model', () => {
  it.each(['fable', 'Fable', 'fable[1m]'])('names the full id of %s', async (value) => {
    const res = await listRuntimeModels('claude', {
      env: {},
      listClaude: async () => [{ value, displayName: 'Fable' }],
    });
    expect(res.filtered).toContainEqual(
      expect.objectContaining({ id: value, resolved_id: 'claude-fable-5-1', reason: 'blocked' }),
    );
  });
});
