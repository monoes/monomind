/**
 * Repository-wide accuracy numbers (#873), one command:
 *
 *   pnpm --filter @monoes/monograph run eval:accuracy
 *
 * Takes several minutes and needs git history (the pinned commit), so it is not
 * part of the test run. It prints each metric next to baseline-repo.json and
 * fails on a regression. `MONOMIND_GRAPH_GATE_COMMIT=<rev>` measures another
 * revision (reported, not judged); the other switches are described in gate.ts.
 *
 * baseline-repo.json is the current code measured on the sources of the pinned
 * commit, so `commit` names the corpus. The audit's own numbers, which the code
 * of that commit produced, are in audit-98661f25f.json. CI runs this nightly
 * (.github/workflows/graph-eval.yml, job `accuracy-repo`).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type Baseline,
  baselineOf,
  caseRow,
  judgeCase,
  judgeMetric,
  metricRows,
  publish,
  UPDATE,
  writeReport,
} from './gate.js';
import { AUDIT_COMMIT, measureRepository, type RepoMeasurement } from './repo.js';

const BASELINE = fileURLToPath(new URL('./baseline-repo.json', import.meta.url));

/** How far a repository ratio may drop before it counts as a regression. */
const TOLERANCE = 0.01;
/** Timings vary with the machine and its load: only a multiple of the baseline fails. */
const TIME_FACTOR = 3;

interface RepoBaseline {
  commit: string;
  timings: RepoMeasurement['timings'];
  metrics: Baseline;
}

function judge(now: RepoMeasurement, baseline: RepoBaseline): string[] {
  const problems = Object.entries(now.metrics).flatMap(
    ([name, metric]) =>
      judgeMetric(name, metric, baseline.metrics[name], { tolerance: TOLERANCE }) ?? [],
  );
  for (const [name, ms] of Object.entries(now.timings)) {
    const budget = baseline.timings[name as keyof RepoMeasurement['timings']] * TIME_FACTOR;
    if (ms > budget) problems.push(`${name} took ${ms} ms, budget ${budget} ms`);
  }
  return problems;
}

// reason: minutes long and needs git history; run by `eval:accuracy` (#873).
describe.skipIf(import.meta.env.MODE !== 'accuracy-repo')('repository accuracy (#873)', () => {
  it('reports the metrics and holds the recorded baseline', async () => {
    const commit = process.env.MONOMIND_GRAPH_GATE_COMMIT ?? AUDIT_COMMIT;
    const now = await measureRepository(commit, (line) => process.stdout.write(`${line}\n`));
    if (UPDATE) {
      const record: RepoBaseline = {
        commit,
        timings: now.timings,
        metrics: baselineOf(now.metrics),
      };
      writeFileSync(BASELINE, `${JSON.stringify(record, null, 2)}\n`);
    }
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as RepoBaseline;
    publish(`Repository accuracy at ${commit}`, [
      ...metricRows(now.metrics, baseline.metrics),
      '',
      `Graph: ${now.graph.nodes} nodes, ${now.graph.edges} edges`,
      `Timings (ms, baseline in brackets): ${Object.entries(now.timings)
        .map(([k, v]) => `${k} ${v} (${baseline.timings[k as keyof typeof now.timings]})`)
        .join(', ')}`,
      '',
      '| case | issue | verdict | observed |',
      '|---|---|---|---|',
      ...now.verdicts.map(({ c, verdict }) => caseRow(c, verdict)),
    ]);
    writeReport('graph-accuracy-repo', {
      commit,
      metrics: now.metrics,
      timings: now.timings,
      graph: now.graph,
      cases: Object.fromEntries(now.verdicts.map(({ c, verdict }) => [c.id, verdict])),
    });
    if (commit !== baseline.commit) return;
    expect([
      ...judge(now, baseline),
      ...now.verdicts.flatMap(({ c, verdict }) => judgeCase(c, verdict) ?? []),
    ]).toEqual([]);
  }, 1_800_000);
});
