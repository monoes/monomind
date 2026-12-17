// Token and cost estimate of the localisation eval's dry run (#892). It reads
// earlier ledgers and a price; it calls no model and spends nothing.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs helper without type declarations
import * as est from './estimate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ledger = (f: string) =>
  readFileSync(join(HERE, 'results', f), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const row = (arm: string, variant: string, input: number, out: number, usd: number) => ({
  arm,
  variant,
  costUsd: usd,
  tokens: input + out,
  usage: {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: input,
    output_tokens: out,
  },
});

describe('price and cost', () => {
  it('reproduces the cost of every trial in the committed ledgers from its usage', () => {
    const price = est.resolvePrice('claude-sonnet-5-5');
    const rows = [...ledger('2026-12-full.jsonl'), ...ledger('2026-12-title.jsonl')];
    expect(rows).toHaveLength(360);
    for (const r of rows) expect(est.usageCost(r.usage, price)).toBeCloseTo(r.costUsd, 6);
  });

  it('has no built-in price for an unknown model and takes one from --price', () => {
    expect(() => est.resolvePrice('some-other-model')).toThrow(/--price/);
    expect(est.resolvePrice('some-other-model', '1,2,0.5,8')).toEqual({
      input: 1,
      cacheWrite: 2,
      cacheRead: 0.5,
      output: 8,
      source: '--price',
    });
  });

  it('rejects a malformed --price', () => {
    for (const bad of ['1,2,3', 'a,b,c,d', '1,2,3,-4', '']) {
      expect(() => est.parsePrice(bad), bad).toThrow(/--price/);
    }
  });

  it('prices a usage object with all four token classes per million tokens', () => {
    const price = { input: 2, cacheWrite: 4, cacheRead: 0.1, output: 10 };
    const usd = est.usageCost(
      {
        input_tokens: 1e6,
        cache_creation_input_tokens: 1e6,
        cache_read_input_tokens: 1e6,
        output_tokens: 1e6,
      },
      price,
    );
    expect(usd).toBeCloseTo(16.1, 9);
  });
});

describe('priorsFromLedgers', () => {
  it('averages tokens, usage and cost per variant and arm, defaulting the variant to full', () => {
    const priors = est.priorsFromLedgers([
      row('grep', 'full', 100, 10, 0.1),
      { ...row('grep', 'full', 300, 30, 0.3), variant: undefined },
      row('graph', 'title', 500, 50, 0.5),
    ]);
    expect(priors['full/grep'].n).toBe(2);
    expect(priors['full/grep'].tokens).toBe(220);
    expect(priors['full/grep'].usd).toBeCloseTo(0.2, 9);
    expect(priors['title/graph'].n).toBe(1);
    expect(priors['full/graph']).toBeUndefined();
  });
});

describe('estimateRuns', () => {
  const price = { input: 2, cacheWrite: 4, cacheRead: 0.1, output: 10 };
  const rows = [
    row('grep', 'full', 1_000_000, 0, 0),
    row('grep', 'full', 3_000_000, 0, 0),
    row('graph', 'full', 4_000_000, 0, 0),
  ];
  const priors = est.priorsFromLedgers(rows);
  const base = { arms: ['grep', 'graph'], variant: 'full', price, priors, runCapUsd: 1.5 };

  it('multiplies trials by tasks, arms and seeds', () => {
    const e = est.estimateRuns({ ...base, tasks: 30, seeds: 3 });
    expect(e.trials).toBe(180);
    expect(e.perArm.map((a: { arm: string; trials: number }) => [a.arm, a.trials])).toEqual([
      ['grep', 90],
      ['graph', 90],
    ]);
  });

  it('prices each arm from its own mean usage', () => {
    const e = est.estimateRuns({ ...base, tasks: 10, seeds: 1 });
    // grep reads 2M tokens/trial at $0.10/M = $0.20; graph 4M = $0.40
    expect(e.perArm[0].usdPerTrial).toBeCloseTo(0.2, 9);
    expect(e.perArm[1].usdPerTrial).toBeCloseTo(0.4, 9);
    expect(e.totalUsd).toBeCloseTo(10 * 0.2 + 10 * 0.4, 9);
    expect(e.perArm[0].basis).toBe('ledger');
  });

  it('falls back to the variant mean, then to the other variant, then to nothing', () => {
    const e = est.estimateRuns({ ...base, arms: ['grep', 'hint-line'], tasks: 1, seeds: 1 });
    expect(e.perArm[1].basis).toBe('variant-mean');
    expect(e.perArm[1].usdPerTrial).toBeCloseTo((0.2 * 2 + 0.4) / 3, 9);

    const t = est.estimateRuns({ ...base, variant: 'title', tasks: 1, seeds: 1 });
    expect(t.perArm.every((a: { basis: string }) => a.basis === 'other-variant')).toBe(true);

    const none = est.estimateRuns({ ...base, priors: {}, tasks: 1, seeds: 1, assumeUsd: 0.3 });
    expect(none.perArm.every((a: { basis: string }) => a.basis === 'assumed')).toBe(true);
    expect(none.totalUsd).toBeCloseTo(0.6, 9);
  });

  it('scales the estimate and bounds it by the per-trial cap', () => {
    const e = est.estimateRuns({ ...base, tasks: 10, seeds: 1, scale: 2 });
    expect(e.totalUsd).toBeCloseTo(12, 9);
    expect(e.ceilingUsd).toBe(20 * 1.5);
  });

  it('reports a p90 trial cost bound at least as high as the mean', () => {
    const r = [0.05, 0.06, 0.07, 0.08, 0.5].map((usd) => row('grep', 'full', 0, 0, usd));
    const priors2 = est.priorsFromLedgers(
      r.map((x) => ({ ...x, usage: { ...x.usage, output_tokens: x.costUsd * 1e5 } })),
    );
    const e = est.estimateRuns({
      tasks: 1,
      seeds: 1,
      arms: ['grep'],
      variant: 'full',
      price: { input: 0, cacheWrite: 0, cacheRead: 0, output: 10 },
      priors: priors2,
      runCapUsd: 1.5,
    });
    expect(e.p90Usd).toBeGreaterThanOrEqual(e.totalUsd);
  });

  it('rejects a non-positive seed or task count', () => {
    expect(() => est.estimateRuns({ ...base, tasks: 0, seeds: 1 })).toThrow();
    expect(() => est.estimateRuns({ ...base, tasks: 1, seeds: 0 })).toThrow();
  });
});

describe('run.mjs dry run', () => {
  const dry = (...args: string[]) =>
    spawnSync(process.execPath, [join(HERE, 'run.mjs'), ...args], {
      encoding: 'utf8',
      // no `claude` on PATH: a dry run that tried to spawn one would fail
      env: { ...process.env, PATH: dirname(process.execPath) },
    });

  it('prints the plan and the estimate for the harder set and spends nothing', () => {
    const r = dry(
      '--tasks-file',
      'tasks-hard.json',
      '--seeds',
      '3',
      '--model',
      'claude-sonnet-5-5',
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('19 tasks x 6 arms');
    expect(r.stdout).toContain('= 342 trials');
    expect(r.stdout).toMatch(/expected \$\d+\.\d\d; p90-trial bound/);
    expect(r.stdout).toContain('DRY RUN: nothing spawned, $0 spent');
  });

  it('asks for --price on a model it cannot price, and refuses --dry-run with --execute', () => {
    const noPrice = dry('--model', 'some-other-model');
    expect(noPrice.status).not.toBe(0);
    expect(noPrice.stderr).toMatch(/--price/);
    expect(dry('--model', 'some-other-model', '--price', '1,2,0.1,5').status).toBe(0);
    const both = dry('--dry-run', '--execute');
    expect(both.status).not.toBe(0);
    expect(both.stderr).toMatch(/exclude each other/);
  });
});
