// #860: `agent exec`'s cost_usd on a resumed Claude session covers this turn
// only. The real runner and exec engine over a scripted SDK query and a fake
// transcript: no CLI, no network.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AgentExecOptions, runAgentExec } from '../../src/orgrt/agent-exec.js';
import { ClaudeAgentRunner } from '../../src/orgrt/agent-runner-claude.js';

const sid = '5f0b6a1e-8d0c-4f55-9c57-0d6f2f3a1b2c';

const sdkUsage = (input: number, extra: Record<string, unknown> = {}) => ({
  inputTokens: input,
  outputTokens: 5,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  ...extra,
});

const costState = (totalCostUSD: number, modelUsage: Record<string, unknown> = {}) =>
  `${JSON.stringify({ type: 'cost-state', sessionId: sid, totalCostUSD, modelUsage })}\n`;

const made: string[] = [];

/** A Claude config dir whose transcript for `sid` holds `lines`. */
function configDir(lines?: string): { dir: string; transcript: string } {
  const dir = mkdtempSync(join(tmpdir(), 'cc-cost-'));
  made.push(dir);
  const project = join(dir, 'projects', '-some-project');
  mkdirSync(project, { recursive: true });
  const transcript = join(project, `${sid}.jsonl`);
  if (lines !== undefined) writeFileSync(transcript, lines);
  return { dir, transcript };
}

const result = (total: number, extra: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: sid,
  usage: { input_tokens: 1, output_tokens: 1 },
  total_cost_usd: total,
  ...extra,
});

/** A runner whose n-th query yields `turns[n]` (the last one repeats). */
function claude(turns: unknown[][], onQuery?: (n: number) => void): ClaudeAgentRunner {
  let n = 0;
  const queryFn = () => {
    const messages = turns[Math.min(n, turns.length - 1)];
    const call = n++;
    return (async function* () {
      yield* messages;
      onQuery?.(call);
    })();
  };
  return new ClaudeAgentRunner(queryFn as never);
}

async function exec(runner: ClaudeAgentRunner, over: Partial<AgentExecOptions> = {}) {
  const events: Record<string, any>[] = [];
  const done = runAgentExec({
    runtime: 'claude',
    prompt: 'hi',
    maxTurns: 1,
    toolTimeoutMs: 60_000,
    returnGraceMs: 10,
    ...over,
    runnerOverride: runner,
    emit: (ev) => events.push(ev),
    stdin: new PassThrough(),
  });
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(10_000);
  const exit = await done;
  const of = (t: string) => events.filter((e) => e.type === t);
  return {
    exit,
    usage: of('usage').map((e) => e.cost_usd),
    result: of('result')[0],
    errors: of('error').map((e) => e.code),
  };
}

const resumed = (dir: string) => ({ resume: sid, env: { CLAUDE_CONFIG_DIR: dir } });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => vi.unstubAllEnvs());

describe('agent exec cost_usd on a resumed Claude session (#860)', () => {
  it('leaves out what the earlier turns cost', async () => {
    const { dir } = configDir(costState(0.00025));
    const r = await exec(claude([[result(0.00075)]]), resumed(dir));
    expect(r.usage).toHaveLength(1);
    expect(r.usage[0]).toBeCloseTo(0.0005, 10);
    expect(r.result.cost_usd).toBeCloseTo(0.0005, 10);
  });

  it('subtracts the last cost-state record, once, across the turn results', async () => {
    const { dir } = configDir(costState(0.1) + costState(1));
    const r = await exec(claude([[result(1.25), result(1.75)]]), resumed(dir));
    expect(r.usage).toEqual([0.25, 0.5]);
    expect(r.result.cost_usd).toBe(0.75);
  });

  it('counts the total whole when the runtime restarted it', async () => {
    const { dir } = configDir(costState(2));
    const r = await exec(claude([[result(0.5), result(2.5)]]), resumed(dir));
    expect(r.usage).toEqual([0.5, 2]);
    expect(r.result.cost_usd).toBe(2.5);
  });

  it('counts the total whole when the transcript records none to restore', async () => {
    const { dir } = configDir(`${JSON.stringify({ type: 'last-prompt' })}\n`);
    const r = await exec(claude([[result(0.5)]]), resumed(dir));
    expect(r.result.cost_usd).toBe(0.5);
  });

  it('is null, not the running total, when the transcript cannot be read', async () => {
    const { dir } = configDir();
    const r = await exec(claude([[result(0.5)]]), resumed(dir));
    expect(r.usage).toEqual([null]);
    expect(r.result.cost_usd).toBeNull();
    const free = await exec(claude([[result(0)]]), resumed(dir));
    expect(free.result.cost_usd).toBe(0);
  });

  it('is null when restored model totals show up that no record accounts for', async () => {
    const { dir } = configDir(`${JSON.stringify({ type: 'last-prompt' })}\n`);
    const modelUsage = {
      'claude-sonnet-5-5': sdkUsage(100),
      'claude-opus-5-5': sdkUsage(40, { costBasis: 'list' }),
    };
    const r = await exec(claude([[result(0.5, { modelUsage })]]), resumed(dir));
    expect(r.result.cost_usd).toBeNull();
  });

  it('reports a fresh session as the SDK does', async () => {
    const { dir } = configDir(costState(0.25));
    const r = await exec(claude([[result(0.75)]]), { env: { CLAUDE_CONFIG_DIR: dir } });
    expect(r.result.cost_usd).toBe(0.75);
  });

  it('checks --budget-usd against this turn only', async () => {
    const { dir } = configDir(costState(5));
    const under = await exec(claude([[result(5.5)]]), { ...resumed(dir), budgetUsd: 1 });
    expect(under).toMatchObject({ exit: 0, errors: [] });
    const over = await exec(claude([[result(6.5)]]), { ...resumed(dir), budgetUsd: 1 });
    expect(over).toMatchObject({ exit: 1, errors: ['budget'] });
  });

  const limited = (total: number) =>
    result(total, { is_error: true, result: 'API Error: 429 Too Many Requests' });

  it('keeps what a rate-limited attempt cost in the turn total', async () => {
    vi.useFakeTimers();
    const { dir, transcript } = configDir(costState(1));
    // The failed attempt records its own total, which the retry then restores.
    const runner = claude([[limited(1.25)], [result(1.75)]], (n) => {
      if (n === 0) appendFileSync(transcript, costState(1.25));
    });
    const r = await exec(runner, resumed(dir));
    expect(r.usage).toEqual([0.25, 0.5]);
    expect(r.result.cost_usd).toBe(0.75);
  });

  it('applies --budget-usd to all attempts of the turn together', async () => {
    vi.useFakeTimers();
    const runner = claude([[limited(0.75)], [result(0.5)]]);
    const r = await exec(runner, { budgetUsd: 1 });
    expect(r).toMatchObject({ exit: 1, errors: ['budget'] });
  });

  it('passes --budget-usd to Claude SDK as maxBudgetUsd and stops on error_max_budget_usd', async () => {
    vi.stubEnv('MONOMIND_EXEC_HARD_BUDGET', '1');
    const seenOptions: Record<string, unknown>[] = [];
    let call = 0;
    const turns = [
      [
        {
          type: 'result',
          subtype: 'error_max_budget_usd',
          is_error: true,
          session_id: sid,
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.09,
        },
      ],
    ];
    const queryFn = ({ options }: { options: Record<string, unknown> }) => {
      seenOptions.push(options);
      const msgs = turns[call++];
      return (async function* () {
        yield* msgs;
      })();
    };
    const r = await exec(new ClaudeAgentRunner(queryFn as never), { budgetUsd: 0.1 });
    expect(seenOptions).toHaveLength(1);
    expect(seenOptions[0].maxBudgetUsd).toBeCloseTo(0.1);
    expect(r).toMatchObject({ exit: 1, errors: ['budget'] });
    expect(r.result).toBeUndefined();
    expect(r.usage[0]).toBeCloseTo(0.09);
  });

  it('passes remaining budget as maxBudgetUsd on a rate-limit retry', async () => {
    vi.stubEnv('MONOMIND_EXEC_HARD_BUDGET', '1');
    vi.useFakeTimers();
    const seenOptions: Record<string, unknown>[] = [];
    let call = 0;
    const turns = [[limited(0.06)], [result(0.03)]];
    const queryFn = ({ options }: { options: Record<string, unknown> }) => {
      seenOptions.push(options);
      const msgs = turns[call++];
      return (async function* () {
        yield* msgs;
      })();
    };
    const r = await exec(new ClaudeAgentRunner(queryFn as never), { budgetUsd: 0.1 });
    expect(r).toMatchObject({ exit: 0, errors: [] });
    expect(seenOptions).toHaveLength(2);
    expect(seenOptions[0].maxBudgetUsd).toBeCloseTo(0.1);
    expect(seenOptions[1].maxBudgetUsd).toBeCloseTo(0.04);
  });
});

describe('claude runner cost_usd stays the running total (org budgets meter it)', () => {
  it('sets no maxBudgetUsd unless the hard stop is asked for', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const queryFn = ({ options }: { options: Record<string, unknown> }) => {
      seen.push(options);
      return (async function* () {
        yield result(0.01);
      })();
    };
    await exec(new ClaudeAgentRunner(queryFn as never), { budgetUsd: 0.1 });
    expect(seen[0].maxBudgetUsd).toBeUndefined();
  });

  it('adds run_cost_usd beside the SDK total', async () => {
    const { dir } = configDir(costState(1));
    const out: any[] = [];
    for await (const m of claude([[result(1.5)]]).run({
      tools: [],
      prompt: (async function* () {})(),
      systemPrompt: '',
      cwd: '/',
      maxTurns: 1,
      ...resumed(dir),
    } as never))
      out.push(m);
    expect(out[0]).toMatchObject({ cost_usd: 1.5, run_cost_usd: 0.5 });
  });
});
