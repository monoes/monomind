// packages/@monomind/cli/__tests__/orgrt/session-cost-resume.test.ts
//
// The SDK's total_cost_usd and modelUsage are cumulative per CLI PROCESS, and a
// resumed session runs in a new process. Claude Code carries the old total into
// the new process only when the resumed session was the last one to exit in
// that project directory — in an org, with several roles sharing a cwd, it
// usually starts again from zero. Deltas keyed by session id alone turned the
// first turn after such a resume into max(0, small - previous) = 0: on the
// 2.16.0 release run nine turns of >100k tokens were billed at ~$0.
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrgBus } from '../../src/orgrt/bus.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { Mailbox } from '../../src/orgrt/mailbox.js';
import { runAgentSession } from '../../src/orgrt/session.js';
import { CumulativeMeter } from '../../src/orgrt/cumulative-meter.js';

const dir = () => mkdtempSync(join(tmpdir(), 'sess-cost-'));
const role = { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any;

/** Process 1 answers one message; every later process answers the rest. Each
 *  process reports its own cumulative series for the SAME session id. */
async function runProcesses(series: number[][], tokens?: number[][]) {
  const bus = new OrgBus('o', 'r', dir());
  const costs: number[] = [];
  const toks: number[] = [];
  bus.subscribe((e) => {
    if (e.type !== 'usage') return;
    costs.push((e.data as { cost_usd: number }).cost_usd);
    toks.push((e.data as { tokens: number }).tokens);
  });
  const mailbox = new Mailbox();
  const total = series.reduce((n, s) => n + s.length, 0);
  let pushed = 0;
  if (total > 0) mailbox.push(`m${pushed++}`);
  const resumes: (string | undefined)[] = [];
  let call = 0;
  const fakeQuery = ({ prompt, options }: any) =>
    (async function* () {
      const mine = series[call];
      const mineTok = tokens?.[call];
      call++;
      resumes.push(options?.resume);
      const it = prompt[Symbol.asyncIterator]();
      for (let i = 0; i < mine.length; i++) {
        await it.next();
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'sdk-sess',
          usage: { input_tokens: 0, output_tokens: 0 },
          ...(mineTok
            ? { modelUsage: { m: { inputTokens: mineTok[i], outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } }
            : {}),
          total_cost_usd: mine[i],
        };
        if (pushed < total) mailbox.push(`m${pushed++}`);
      }
      if (call === series.length) mailbox.close();
    })();
  const policy = new PolicyEngine('coder', {}, bus, '/work');
  await runAgentSession({
    org: 'o', role, bus, policy, mailbox, cwd: '/work',
    deliver: async () => 'delivered',
    queryFn: fakeQuery as any,
  });
  return { costs, toks, policy, resumes };
}

describe('per-turn cost after a resume in a new process', () => {
  it('counts the new process from its own zero when the cumulative restarted', async () => {
    const { costs, policy, resumes } = await runProcesses([[2.0], [0.3, 0.5]]);
    expect(resumes).toEqual([undefined, 'sdk-sess']); // really a resume of the same session
    expect(costs[0]).toBeCloseTo(2.0);
    expect(costs[1]).toBeCloseTo(0.3);
    expect(costs[2]).toBeCloseTo(0.2);
    expect(policy.usageUsd).toBeCloseTo(2.5);
  });

  it('still counts only the increase when the new process carried the old total over', async () => {
    const { costs, policy } = await runProcesses([[2.0], [2.3, 2.5]]);
    expect(costs.map((c) => Number(c.toFixed(6)))).toEqual([2.0, 0.3, 0.2]);
    expect(policy.usageUsd).toBeCloseTo(2.5);
  });

  it('does the same for cumulative modelUsage tokens', async () => {
    const { toks, policy } = await runProcesses([[1], [1, 1]], [[2000], [300, 500]]);
    expect(toks).toEqual([2000, 300, 200]);
    expect(policy.usage).toBe(2500);
  });
});

// #863: only Claude starts a resumed session's totals where the transcript left
// them. Every other runner reports a sum that starts at zero on each run().
describe('per-turn cost of a runner whose totals start at zero on each run', () => {
  it('counts a new run whole even when it costs more than the previous one', async () => {
    const bus = new OrgBus('o', 'r', dir());
    const costs: number[] = [];
    bus.subscribe((e) => {
      if (e.type === 'usage') costs.push((e.data as { cost_usd: number }).cost_usd);
    });
    const mailbox = new Mailbox();
    mailbox.push('m0');
    const totals = [0.5, 0.75];
    let call = 0;
    const runner = {
      async *run({ prompt }: any) {
        const total = totals[call++];
        await prompt[Symbol.asyncIterator]().next();
        yield { type: 'result' as const, subtype: 'success', session_id: 's', cost_usd: total };
        if (call < totals.length) mailbox.push(`m${call}`);
        else mailbox.close();
      },
    };
    const policy = new PolicyEngine('coder', {}, bus, '/work');
    await runAgentSession({
      org: 'o', role, bus, policy, mailbox, cwd: '/work',
      deliver: async () => 'delivered',
      runner,
    });
    expect(costs).toEqual([0.5, 0.75]);
    expect(policy.usageUsd).toBe(1.25);
  });
});

describe('CumulativeMeter', () => {
  it('turns a cumulative series into deltas and floors a same-process dip at 0', () => {
    const m = new CumulativeMeter<{ usd: number }>();
    m.newProcess();
    expect(m.delta('s', { usd: 1 }).usd).toBe(1);
    expect(m.delta('s', { usd: 1.5 }).usd).toBe(0.5);
    expect(m.delta('s', { usd: 1.4 }).usd).toBe(0);
  });

  // #863: the third argument is what the new process's totals started from.
  const usd = (n: number) => ({ usd: n });
  const resumed = (counted: number | undefined, untracked = false) =>
    new CumulativeMeter(counted === undefined ? {} : { s: usd(counted) }, untracked);

  it('subtracts a restored total that was already counted', () => {
    expect(resumed(2).delta('s', usd(2.5), usd(2)).usd).toBe(0.5);
  });

  it('adds restored spend that was never counted', () => {
    expect(resumed(2).delta('s', usd(3.5), usd(3)).usd).toBe(1.5);
    expect(resumed(undefined).delta('s', usd(3.5), usd(3)).usd).toBe(3.5);
  });

  it('counts only the new spend when the transcript is behind what was counted', () => {
    // The last process was killed before it recorded its total.
    expect(resumed(2).delta('s', usd(2.5), usd(1)).usd).toBe(1.5);
  });

  it('counts everything when the report is below the record: nothing was restored', () => {
    expect(resumed(2).delta('s', usd(0.5), usd(2)).usd).toBe(0.5);
  });

  it('takes a restored total as counted for sessions an old checkpoint does not list', () => {
    const m = resumed(undefined, true);
    m.add('s', usd(0.25));
    expect(m.snapshot()).toEqual({});
    expect(m.delta('s', usd(3.5), usd(3)).usd).toBe(0.5);
  });

  it('counts what was added ahead of a report that never came', () => {
    const m = new CumulativeMeter<{ usd: number }>();
    m.delta('s', usd(1));
    m.add('s', usd(0.5));
    m.add('t', usd(0.25));
    expect(m.snapshot()).toEqual({ s: usd(1.5), t: usd(0.25) });
    m.newProcess();
    expect(m.delta('s', usd(2), usd(1.5)).usd).toBe(0.5);
  });

  it('drops what was added once its report includes it', () => {
    const m = new CumulativeMeter<{ usd: number }>();
    m.add('s', usd(0.5));
    expect(m.delta('s', usd(0.75)).usd).toBe(0.75);
    expect(m.snapshot()).toEqual({ s: usd(0.75) });
  });

  it('keeps what was counted across an opening report of nothing', () => {
    const m = resumed(2);
    expect(m.delta('s', usd(0)).usd).toBe(0);
    expect(m.snapshot()).toEqual({ s: usd(2) });
    expect(m.delta('s', usd(2.5), usd(2)).usd).toBe(0.5);
  });

  it('keeps sessions apart', () => {
    const m = new CumulativeMeter<{ usd: number }>();
    m.newProcess();
    expect(m.delta('a', { usd: 1 }).usd).toBe(1);
    expect(m.delta('b', { usd: 0.5 }).usd).toBe(0.5);
  });
});
