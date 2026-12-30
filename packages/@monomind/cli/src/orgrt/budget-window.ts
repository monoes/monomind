// packages/@monomind/cli/src/orgrt/budget-window.ts
/**
 * Rolling time-window USD budget enforcement (`run_config.budget_window`)
 * evaluated before each scheduled org tick.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readHistory } from './reporting.js';
import { projectOrgsDir } from './types.js';

export type BudgetWindowPeriod = 'day' | 'week' | 'month';

export interface BudgetWindowConfig {
  usd: number;
  per: BudgetWindowPeriod;
}

export interface BudgetWindowCheckResult {
  allowed: boolean;
  spentUsd: number;
  limitUsd: number;
  per: BudgetWindowPeriod;
  windowMs: number;
  /** Runs in the window whose recorded cost was null or incomplete (`costComplete === false`). */
  unpricedRuns: number;
  reason?: string;
}

const DAY_MS = 24 * 60 * 60 * 1_000;

export function budgetWindowMs(per: BudgetWindowPeriod): number {
  switch (per) {
    case 'day':
      return DAY_MS;
    case 'week':
      return 7 * DAY_MS;
    case 'month':
      return 30 * DAY_MS;
  }
}

/**
 * Sum completed run costs from `<org>/history.jsonl` within the rolling window
 * ending at `nowMs` and check against `config.usd`.
 */
export function checkBudgetWindow(
  cwd: string,
  org: string,
  config: BudgetWindowConfig,
  nowMs = Date.now(),
): BudgetWindowCheckResult {
  const windowMs = budgetWindowMs(config.per);
  const cutoff = nowMs - windowMs;
  const history = readHistory(cwd, org);

  // A resumed run appends its summary again, holding the whole run's cost.
  const runs = new Map(history.map((run, i) => [run.run ?? i, run]));
  let spentUsd = 0;
  let unpricedRuns = 0;
  for (const run of runs.values()) {
    const ts = run.endedAt ?? run.startedAt;
    if (ts === null || ts === undefined || ts < cutoff) continue;
    const hasCost = typeof run.totalCostUsd === 'number' && Number.isFinite(run.totalCostUsd);
    if (hasCost) {
      spentUsd += run.totalCostUsd as number;
    }
    if (!hasCost || run.costComplete === false) {
      unpricedRuns++;
    }
  }

  if (spentUsd >= config.usd) {
    const unpricedNote =
      unpricedRuns > 0
        ? ` (lower bound; ${unpricedRuns} run${unpricedRuns === 1 ? '' : 's'} had null or incomplete cost)`
        : '';
    return {
      allowed: false,
      spentUsd,
      limitUsd: config.usd,
      per: config.per,
      windowMs,
      unpricedRuns,
      reason: `budget_window exceeded for "${org}": spent $${spentUsd.toFixed(2)} of $${config.usd.toFixed(2)} per ${config.per} (rolling window)${unpricedNote}`,
    };
  }

  return {
    allowed: true,
    spentUsd,
    limitUsd: config.usd,
    per: config.per,
    windowMs,
    unpricedRuns,
  };
}

/** Read `run_config.budget_window` from an org's saved JSON definition, if valid. */
export function readOrgBudgetWindow(cwd: string, org: string): BudgetWindowConfig | undefined {
  const defPath = join(projectOrgsDir(cwd), `${org}.json`);
  if (!existsSync(defPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(defPath, 'utf8')) as {
      run_config?: { budget_window?: unknown };
    };
    const bw = raw?.run_config?.budget_window as Record<string, unknown> | undefined;
    if (
      bw &&
      typeof bw === 'object' &&
      typeof bw.usd === 'number' &&
      Number.isFinite(bw.usd) &&
      bw.usd > 0 &&
      (bw.per === 'day' || bw.per === 'week' || bw.per === 'month')
    ) {
      return { usd: bw.usd, per: bw.per };
    }
  } catch {
    /* malformed def is handled by startOrg */
  }
  return undefined;
}
