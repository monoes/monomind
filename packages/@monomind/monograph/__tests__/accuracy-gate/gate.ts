/**
 * How the accuracy gate judges what it measured (#873). Same convention as the
 * knowledge retrieval gate (#893).
 *
 * A case states the behaviour that SHOULD hold. A case that does not hold yet
 * names the open issue in `knownFailure`: it still runs, and it fails the suite
 * as soon as the behaviour holds, so the fix has to remove the mark. Setup
 * assertions (`expect` inside `check`) fail the suite either way, so a known
 * failure cannot pass because its fixture broke. Metrics are compared with the
 * recorded baseline and fail on any drop.
 *
 * `MONOMIND_GRAPH_GATE_STRICT=1` ignores the marks: every case must hold.
 * `MONOMIND_GRAPH_GATE_UPDATE=1` rewrites the recorded baseline.
 * `MONOMIND_GRAPH_GATE_OUT=<dir>` keeps JSON reports of the run.
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ratio } from './score.js';

export type KnownIssue = 874 | 875 | 876 | 877 | 886;

export interface Verdict {
  /** Whether the wanted behaviour holds. */
  holds: boolean;
  /** What was seen, for the report and the failure message. */
  observed: string;
}

export interface GateCase<Context> {
  id: string;
  /** The behaviour that should hold. */
  wants: string;
  /** The open issue that makes this case fail today. */
  knownFailure?: KnownIssue;
  check(context: Context): Verdict | Promise<Verdict>;
}

export const STRICT = process.env.MONOMIND_GRAPH_GATE_STRICT === '1';
export const UPDATE = process.env.MONOMIND_GRAPH_GATE_UPDATE === '1';

/** Why this verdict fails the gate, or null when it passes. */
export function judgeCase<Context>(
  c: GateCase<Context>,
  verdict: Verdict,
  strict = STRICT,
): string | null {
  if (c.knownFailure && !strict) {
    return verdict.holds
      ? `${c.id} holds now (${verdict.observed}). Remove knownFailure: ${c.knownFailure} ` +
          'from the case so it is gated from here on.'
      : null;
  }
  return verdict.holds ? null : `${c.id} does not hold: ${verdict.observed}`;
}

export type Metrics = Record<string, Ratio>;

/** `found/total` per metric, as recorded in a baseline file. */
export type Baseline = Record<string, { found: number; total: number }>;

export const baselineOf = (metrics: Metrics): Baseline =>
  Object.fromEntries(
    Object.entries(metrics).map(([name, { found, total }]) => [name, { found, total }]),
  );

const fixed = (found: number, total: number): string =>
  `${(total === 0 ? 1 : found / total).toFixed(3)} (${found}/${total})`;

/**
 * Why one metric fails against its baseline, or null. A ratio may not drop more
 * than `tolerance`. Except for precision, whose denominator is whatever the
 * graph claims, the denominator comes from the ground truth: with `sameTotals`
 * a different one means the corpus or the checker moved and the baseline is stale.
 */
export function judgeMetric(
  name: string,
  now: Ratio,
  baseline: Baseline[string] | undefined,
  options: { tolerance?: number; sameTotals?: boolean } = {},
): string | null {
  const { tolerance = 0, sameTotals = true } = options;
  if (!baseline) return `${name}: no baseline recorded (now ${fixed(now.found, now.total)})`;
  if (sameTotals && !name.endsWith('.precision') && now.total !== baseline.total) {
    return `${name}: ground truth has ${now.total} items, the baseline ${baseline.total}`;
  }
  const before = baseline.total === 0 ? 1 : baseline.found / baseline.total;
  return now.ratio < before - tolerance - 1e-9
    ? `${name} regressed: ${fixed(now.found, now.total)}, baseline ${fixed(baseline.found, baseline.total)}`
    : null;
}

export function judgeMetrics(metrics: Metrics, baseline: Baseline): string[] {
  const names = new Set([...Object.keys(baseline), ...Object.keys(metrics)]);
  return [...names].flatMap((name) => {
    const now = metrics[name];
    if (!now) return [`${name}: in the baseline but not measured`];
    return judgeMetric(name, now, baseline[name]) ?? [];
  });
}

export const metricRows = (metrics: Metrics, baseline: Baseline): string[] => [
  '| metric | now | baseline |',
  '|---|---|---|',
  ...Object.entries(metrics).map(([name, m]) => {
    const b = baseline[name];
    return `| ${name} | ${fixed(m.found, m.total)} | ${b ? fixed(b.found, b.total) : '-'} |`;
  }),
];

/** Where JSON reports go, when asked for. */
export function writeReport(name: string, data: unknown): void {
  const dir = process.env.MONOMIND_GRAPH_GATE_OUT;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
}

/** A table in the CI job summary and on the console. */
export function publish(title: string, lines: string[]): void {
  const text = [`## ${title}`, '', ...lines, ''].join('\n');
  process.stdout.write(`\n${text}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${text}\n`);
}

export const caseRow = <Context>(c: GateCase<Context>, verdict: Verdict): string => {
  const status = verdict.holds ? 'holds' : c.knownFailure ? 'known failure' : 'REGRESSION';
  const observed = verdict.observed.replace(/\s+/g, ' ').replaceAll('|', '/').slice(0, 160);
  return `| ${c.id} | ${c.knownFailure ? `#${c.knownFailure}` : ''} | ${status} | ${observed} |`;
};
