/**
 * The accuracy gate (#873): call edges, impact, test selection, symbols,
 * retrieval and build time on the checked-in corpus. Offline and keyword only,
 * with the TypeScript type checker as ground truth, and for Python, Go, Java,
 * Rust, C#, C and C++ the calls languages.ts lists by hand (#916). The convention for cases
 * and baselines is described in gate.ts; the repository-wide numbers come from
 * repo-benchmark.test.ts.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildCorpus, type Corpus } from './corpus.js';
import { cases, measure } from './evaluate.js';
import {
  type Baseline,
  baselineOf,
  caseRow,
  judgeCase,
  judgeMetrics,
  type Metrics,
  metricRows,
  publish,
  STRICT,
  UPDATE,
  type Verdict,
  writeReport,
} from './gate.js';

const BASELINE = fileURLToPath(new URL('./baseline.json', import.meta.url));

/**
 * Wall-clock ceilings for indexing the ~40-file corpus (under a second from
 * build output on a desktop; the fresh build here also loads the grammars and
 * transforms the sources, about 10 s). Wide on purpose: they catch a build that
 * starts hanging or doing quadratic work, not machine-to-machine noise.
 */
const BUDGET_MS = { fresh: 60_000, noChange: 20_000 };

describe('monograph accuracy gate', () => {
  let corpus: Corpus;
  let metrics: Metrics;
  let baseline: Baseline;
  const rows: string[] = [];
  const observed: Record<string, Verdict> = {};

  beforeAll(async () => {
    corpus = await buildCorpus();
    metrics = await measure(corpus);
    if (UPDATE) writeFileSync(BASELINE, `${JSON.stringify(baselineOf(metrics), null, 2)}\n`);
    baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
  }, 120_000);

  afterAll(() => {
    if (metrics) {
      publish(`Graph accuracy gate${STRICT ? ' (strict)' : ''}`, [
        ...metricRows(metrics, baseline),
        '',
        `Build: fresh ${corpus.fresh.ms.toFixed(0)} ms, unchanged ${corpus.noChange.ms.toFixed(0)} ms`,
        '',
        '| case | issue | verdict | observed |',
        '|---|---|---|---|',
        ...rows,
      ]);
      writeReport('graph-accuracy', {
        metrics,
        cases: observed,
        build: { fresh: corpus.fresh, noChange: corpus.noChange },
      });
    }
    corpus?.close();
  });

  it('has ground truth to judge against', () => {
    const keys = corpus.truth.calls.map((c) => `${c.from} -> ${c.to}#${c.name}`);
    // Calls only a type checker follows: through a re-export, a package entry and `import()`.
    expect(keys).toEqual(
      expect.arrayContaining([
        'packages/core/src/barrel-caller.ts -> packages/core/src/impl.ts#viaBarrel',
        'apps/web/src/main.ts -> packages/core/src/money.ts#formatMoney',
        'apps/web/src/main.ts -> packages/lib/lib/main.ts#greet',
        'apps/web/src/main.ts -> apps/web/src/util.ts#debounce',
        'packages/core/src/dynamic-caller.ts -> packages/core/src/impl.ts#viaDynamic',
      ]),
    );
    expect(keys.filter((k) => k.startsWith('packages/core/src/mentions.ts'))).toEqual([]);
  });

  it('uses each case id once', () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
  });

  for (const c of cases) {
    const mark = c.knownFailure ? ` [fails until #${c.knownFailure}]` : '';
    it(`${c.id}: ${c.wants}${mark}`, async () => {
      const verdict = await c.check(corpus);
      observed[c.id] = verdict;
      rows.push(caseRow(c, verdict));
      expect(judgeCase(c, verdict)).toBeNull();
    });
  }

  it('keeps every metric at or above its baseline', () => {
    expect(judgeMetrics(metrics, baseline)).toEqual([]);
  });

  it('indexes the corpus within the time budgets', () => {
    expect(corpus.fresh.ms).toBeLessThan(BUDGET_MS.fresh);
    expect(corpus.noChange.ms).toBeLessThan(BUDGET_MS.noChange);
  });

  it('leaves the graph as it was when nothing changed', () => {
    const { ms: _fresh, ...fresh } = corpus.fresh;
    const { ms: _again, ...again } = corpus.noChange;
    expect(again).toEqual(fresh);
  });
});
