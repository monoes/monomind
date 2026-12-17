// The trial loop of the localisation eval (#892) with a mocked agent: no
// `claude` process, no model call, no money. run.mjs injects the real spawn.
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs helper without type declarations
import { SpendGuard } from '../ab/lib.mjs';
// @ts-expect-error plain .mjs helper without type declarations
import { runOne, runPlan } from './trial.mjs';

const task = {
  id: 'i1',
  prompt: 'FULL PROMPT',
  promptTitle: 'TITLE PROMPT',
  goldFiles: ['src/a.ts', 'src/b.ts'],
  goldFunctions: [{ file: 'src/a.ts', name: 'foo' }],
};

/** What `claude -p --output-format stream-json` prints for a finished run. */
function stream({
  answer = { files: ['src/a.ts', 'src/b.ts'], functions: ['src/a.ts::foo'] },
  costUsd = 0.1 as number | null,
  tools = ['Grep', 'Read'],
  isError = false,
} = {}) {
  const events: object[] = [
    {
      type: 'system',
      subtype: 'init',
      tools: ['Read', 'Grep', 'Glob'],
      mcp_servers: [],
      model: 'm',
    },
    {
      type: 'assistant',
      message: { content: tools.map((name) => ({ type: 'tool_use', name, input: {} })) },
    },
    {
      type: 'result',
      is_error: isError,
      result: `done\nANSWER: ${JSON.stringify(answer)}`,
      ...(costUsd === null ? {} : { total_cost_usd: costUsd }),
      num_turns: 3,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 1000,
        output_tokens: 50,
      },
      permission_denials: [],
    },
  ];
  return events.map((e) => JSON.stringify(e)).join('\n');
}

const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
const base = (agent: unknown, guard = new SpendGuard(10)) => ({
  run: { task, arm: 'grep', rep: 1 },
  arm: {},
  variant: 'full',
  model: 'm',
  dir: '/work/dir',
  guard,
  runCap: 1.5,
  maxTurns: 40,
  agent,
});

describe('runOne with a mocked agent', () => {
  it('scores the reply against the gold files and functions and counts tokens and tools', () => {
    const rec = runOne(base(() => ok(stream())));
    expect(rec.task).toBe('i1');
    expect(rec.score.parsed).toBe(true);
    expect(rec.score.file[5].all).toBe(true);
    expect(rec.score.func[5].all).toBe(true);
    expect(rec.tokens).toBe(1160);
    expect(rec.tools).toEqual({ total: 2, graph: 0, byName: { Grep: 1, Read: 1 } });
    expect(rec.costKnown).toBe(true);
    expect(rec.chargedUsd).toBeCloseTo(0.1, 9);
    expect(rec.error).toBeNull();
  });

  it('sends the full prompt, or the title prompt for the title variant, with the cap and turn limit', () => {
    const seen: string[][] = [];
    const agent = (argv: string[]) => (seen.push(argv), ok(stream()));
    runOne(base(agent));
    runOne({ ...base(agent), variant: 'title' });
    expect(seen[0][seen[0].indexOf('-p') + 1]).toBe('FULL PROMPT');
    expect(seen[1][seen[1].indexOf('-p') + 1]).toBe('TITLE PROMPT');
    expect(seen[0]).toContain('--max-turns');
    expect(seen[0][seen[0].indexOf('--max-budget-usd') + 1]).toBe('1.50');
    expect(seen[0][seen[0].indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
  });

  it('shrinks the per-trial cap to what the ledger-wide budget has left', () => {
    const guard = new SpendGuard(1);
    guard.spentUsd = 0.7;
    let cap = '';
    runOne(
      base(
        (argv: string[]) => ((cap = argv[argv.indexOf('--max-budget-usd') + 1]), ok(stream())),
        guard,
      ),
    );
    expect(cap).toBe('0.30');
  });

  it('charges the cap when the reply carries no cost, and says so', () => {
    const rec = runOne(base(() => ok(stream({ costUsd: null }))));
    expect(rec.costKnown).toBe(false);
    expect(rec.chargedUsd).toBe(1.5);
  });

  it('records a reply without an ANSWER line as unparsed, and an agent that failed to start', () => {
    const none = runOne(base(() => ok(stream().replace('ANSWER', 'NOPE'))));
    expect(none.answer).toBeNull();
    expect(none.score.parsed).toBe(false);
    expect(none.score.file[5].all).toBe(false);

    const dead = runOne(
      base(() => ({
        status: null,
        stdout: '',
        stderr: 'boom',
        error: new Error('spawn claude ENOENT'),
      })),
    );
    expect(dead.error).toMatch(/ENOENT/);
    expect(dead.score.parsed).toBe(false);
  });

  it('flags a reply the agent marked as an error', () => {
    const rec = runOne(base(() => ok(stream({ isError: true }))));
    expect(rec.error).toBe('error');
  });
});

describe('runPlan', () => {
  const runs = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ task, arm: 'grep', rep: i + 1 }));

  it('runs every trial, appends each record and stops at the spend cap', () => {
    const guard = new SpendGuard(0.25);
    const appended: { rep: number }[] = [];
    const out = runPlan({
      todo: runs(5),
      guard,
      assumeUsd: 0.1,
      runTrial: (run: { rep: number }) => {
        const charged = guard.record(0.1, 0.1);
        return { rep: run.rep, ...charged };
      },
      append: (rec: { rep: number }) => appended.push(rec),
      log: () => {},
    });
    // 0.1 + 0.1 = 0.2; a third trial could pass 0.25, so the loop stops
    expect(appended.map((r) => r.rep)).toEqual([1, 2]);
    expect(out).toEqual({ ran: 2, stoppedEarly: true });
  });

  it('runs nothing when the budget cannot cover one trial', () => {
    const guard = new SpendGuard(0.05);
    let called = 0;
    const out = runPlan({
      todo: runs(3),
      guard,
      assumeUsd: 0.3,
      runTrial: () => (called++, {}),
      append: () => {},
      log: () => {},
    });
    expect(called).toBe(0);
    expect(out).toEqual({ ran: 0, stoppedEarly: true });
  });

  it('finishes the plan when it fits the cap', () => {
    const guard = new SpendGuard(5);
    const out = runPlan({
      todo: runs(3),
      guard,
      assumeUsd: 0.3,
      runTrial: (run: { rep: number }) => ({ rep: run.rep, ...guard.record(0.1, 0.3) }),
      append: () => {},
      log: () => {},
    });
    expect(out).toEqual({ ran: 3, stoppedEarly: false });
  });
});
