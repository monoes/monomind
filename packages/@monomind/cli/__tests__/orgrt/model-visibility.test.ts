// #857 §1 and §5: the context warning follows the served model's window, and
// model_usage / unexpected_models say what this turn really ran on.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resultVisibility } from '../../src/orgrt/agent-exec.js';
import { ClaudeAgentRunner } from '../../src/orgrt/agent-runner-claude.js';

const u = { input: 1, output: 1, cache_read: 1, cache_creation: 1 };

describe('context_warning (#857 §1)', () => {
  const at = (peak: number, window?: number) =>
    resultVisibility(
      {
        type: 'result',
        peak_context_tokens: peak,
        ...(window ? { peak_context_window: window } : {}),
      },
      undefined,
    );

  it('warns past 80% of the served window, not at a fixed 200K', () => {
    expect(at(569_000, 1_000_000)).not.toHaveProperty('context_warning');
    expect(at(800_000, 1_000_000)).not.toHaveProperty('context_warning');
    expect(at(800_001, 1_000_000)).toMatchObject({ context_warning: true });
    expect(at(161_000, 200_000)).toMatchObject({ context_warning: true });
    expect(at(150_000, 200_000)).not.toHaveProperty('context_warning');
  });

  it('says nothing when the window is unknown', () => {
    expect(at(900_000)).toEqual({ peak_context_tokens: 900_000 });
  });
});

describe('unexpected_models (#857 §5)', () => {
  const unexpected = (served: string[], selected: string, helper?: string) =>
    resultVisibility(
      {
        type: 'result',
        model_usage: Object.fromEntries(served.map((s) => [s, u])),
        ...(helper ? { helper_model: helper } : {}),
      },
      selected,
    ).unexpected_models;

  it('leaves the current helper model out', () => {
    expect(
      unexpected(['claude-sonnet-5-5', 'claude-haiku-5-5'], 'claude-sonnet-5-5'),
    ).toBeUndefined();
    expect(
      unexpected(['claude-sonnet-5-5', 'claude-haiku-5-5-20261001'], 'claude-sonnet-5-5'),
    ).toBeUndefined();
  });

  it('still reports a superseded helper, even when it is the configured one', () => {
    const old = 'claude-haiku-4-5-20251001';
    expect(unexpected(['claude-sonnet-5-5', old], 'claude-sonnet-5-5')).toEqual([old]);
    expect(unexpected(['claude-sonnet-5-5', old], 'claude-sonnet-5-5', old)).toEqual([old]);
  });

  it('reports an older model of the selected family, whose id the selected one contains', () => {
    expect(unexpected(['claude-sonnet-5-5', 'claude-sonnet-5'], 'claude-sonnet-5-5')).toEqual([
      'claude-sonnet-5',
    ]);
    expect(unexpected(['claude-opus-5-5', 'claude-opus-4-8'], 'opus')).toEqual(['claude-opus-4-8']);
    // The model asked for stays expected, old as it may be (a third-party endpoint).
    expect(
      unexpected(['claude-sonnet-4-6-20260101'], 'claude-sonnet-4-6'),
    ).toBeUndefined();
  });

  it('leaves out the helper the turn was configured with, and reports any other model', () => {
    expect(
      unexpected(
        ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
        'claude-opus-5-5',
        'claude-sonnet-5-5',
      ),
    ).toBeUndefined();
    expect(unexpected(['claude-sonnet-5-5', 'claude-opus-5-5'], 'claude-sonnet-5-5')).toEqual([
      'claude-opus-5-5',
    ]);
  });
});

const sdkUsage = (input: number, extra: Record<string, unknown> = {}) => ({
  inputTokens: input,
  outputTokens: 5,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  contextWindow: 1_000_000,
  ...extra,
});

/** One scripted turn through the real runner; returns its result message. */
async function runTurn(messages: unknown[], args: Record<string, unknown> = {}) {
  const queryFn = (() =>
    (async function* () {
      yield* messages;
    })()) as never;
  const out: any[] = [];
  for await (const m of new ClaudeAgentRunner(queryFn).run({
    tools: [],
    prompt: (async function* () {})(),
    systemPrompt: '',
    cwd: '/',
    env: {},
    maxTurns: 1,
    ...args,
  } as any))
    out.push(m);
  return out.find((m) => m.type === 'result');
}

const call = (model: string, input: number, parent?: string) => ({
  type: 'assistant',
  session_id: 's1',
  ...(parent ? { parent_tool_use_id: parent } : {}),
  message: { model, content: [], usage: { input_tokens: input, output_tokens: 1 } },
});
const result = (modelUsage: Record<string, unknown>) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: 's1',
  usage: { input_tokens: 1, output_tokens: 1 },
  total_cost_usd: 0,
  modelUsage,
});

describe('claude runner model_usage (#857 §1)', () => {
  it('passes context_window through', async () => {
    const r = await runTurn([result({ 'claude-opus-5-5': sdkUsage(10) })]);
    expect(r.model_usage['claude-opus-5-5']).toEqual({
      input: 10,
      output: 5,
      cache_read: 0,
      cache_creation: 0,
      context_window: 1_000_000,
    });
  });

  it("takes the peak's window from the model that made that main-thread call", async () => {
    const r = await runTurn([
      call('claude-sonnet-4-5-20250929', 170_000),
      call('claude-opus-5-5', 900_000, 'toolu_child'),
      result({
        'claude-sonnet-4-5-20250929': sdkUsage(1, { contextWindow: 200_000 }),
        'claude-opus-5-5': sdkUsage(1),
      }),
    ]);
    expect(r.peak_context_tokens).toBe(170_000);
    expect(r.peak_context_window).toBe(200_000);
    expect(resultVisibility(r, undefined)).toMatchObject({ context_warning: true });
  });

  it('finds the window under a [1m] key', async () => {
    const r = await runTurn([
      call('claude-opus-5-5', 500_000),
      result({ 'claude-opus-5-5[1m]': sdkUsage(1) }),
    ]);
    expect(r.peak_context_window).toBe(1_000_000);
  });
});

/** A Claude config dir whose transcript for `sid` ends with these totals. */
function transcriptDir(sid: string, modelUsage: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'cc-config-'));
  const project = join(dir, 'projects', '-some-project');
  mkdirSync(project, { recursive: true });
  const line = (v: unknown) => JSON.stringify(v);
  writeFileSync(
    join(project, `${sid}.jsonl`),
    [
      line({ type: 'cost-state', sessionId: sid, modelUsage: {} }),
      line({ type: 'assistant', message: { model: 'claude-sonnet-5-5' } }),
      line({ type: 'cost-state', sessionId: sid, modelUsage }),
      line({ type: 'last-prompt' }),
      '',
    ].join('\n'),
  );
  return dir;
}

describe("a resumed session lists only this turn's models (#857 §5)", () => {
  const sid = 'c3d38bbb-1c49-4dd4-8387-233e728b36dc';
  const before = {
    'claude-sonnet-5-5': sdkUsage(100),
    'claude-opus-5-5': sdkUsage(200),
  };

  it('subtracts the totals the transcript restores and drops untouched models', async () => {
    const dir = transcriptDir(sid, before);
    const r = await runTurn(
      [
        result({
          ...before,
          'claude-opus-5-5': { ...sdkUsage(260), outputTokens: 9 },
          'claude-haiku-5-5': sdkUsage(30),
        }),
      ],
      { resume: sid, env: { CLAUDE_CONFIG_DIR: dir } },
    );
    expect(Object.keys(r.model_usage).sort()).toEqual(['claude-haiku-5-5', 'claude-opus-5-5']);
    expect(r.model_usage['claude-opus-5-5']).toMatchObject({ input: 60, output: 4 });
    expect(r.model_usage['claude-haiku-5-5']).toMatchObject({ input: 30, output: 5 });
  });

  it('counts a model whole when the runtime restarted its total', async () => {
    const dir = transcriptDir(sid, before);
    const r = await runTurn([result({ 'claude-opus-5-5': sdkUsage(40) })], {
      resume: sid,
      env: { CLAUDE_CONFIG_DIR: dir },
    });
    expect(r.model_usage['claude-opus-5-5']).toMatchObject({ input: 40 });
  });

  it('without a readable transcript, drops entries this process never priced', async () => {
    const r = await runTurn(
      [
        result({
          'claude-sonnet-5-5': sdkUsage(100),
          'claude-opus-5-5': sdkUsage(40, { costBasis: 'list' }),
        }),
      ],
      { resume: sid, env: { CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'cc-empty-')) } },
    );
    expect(Object.keys(r.model_usage)).toEqual(['claude-opus-5-5']);
  });

  it('keeps every entry when nothing tells them apart, and on a fresh session', async () => {
    const usage = {
      'claude-sonnet-5-5': sdkUsage(100),
      'claude-opus-5-5': sdkUsage(40, { costBasis: 'list' }),
    };
    const fresh = await runTurn([result(usage)], {
      env: { CLAUDE_CONFIG_DIR: transcriptDir(sid, before) },
    });
    expect(Object.keys(fresh.model_usage)).toHaveLength(2);
    const unmarked = await runTurn([result({ 'claude-sonnet-5-5': sdkUsage(100) })], {
      resume: '../../etc/passwd',
    });
    expect(Object.keys(unmarked.model_usage)).toEqual(['claude-sonnet-5-5']);
  });
});
