/**
 * Opportunity 10.3: rolling `run_config.budget_window: { usd, per: 'day' | 'week' | 'month' }`
 * enforced before each scheduled org tick.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  budgetWindowMs,
  checkBudgetWindow,
  type BudgetWindowConfig,
} from '../../src/orgrt/budget-window.js';
import { runScheduledIteration, SCHEDULE_AUDIT_FILE } from '../../src/orgrt/scheduled-run.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

describe('run_config.budget_window schema', () => {
  it('accepts { usd, per: day|week|month } and stays optional by default', () => {
    const base = OrgDefSchema.parse({ name: 'alpha', roles: [{ id: 'lead' }] });
    expect(base.run_config.budget_window).toBeUndefined();

    for (const per of ['day', 'week', 'month'] as const) {
      const parsed = OrgDefSchema.parse({
        name: 'alpha',
        roles: [{ id: 'lead' }],
        run_config: { budget_window: { usd: 12.5, per } },
      });
      expect(parsed.run_config.budget_window).toEqual({ usd: 12.5, per });
    }
  });

  it('rejects non-positive usd or unknown period', () => {
    expect(() =>
      OrgDefSchema.parse({
        name: 'alpha',
        roles: [{ id: 'lead' }],
        run_config: { budget_window: { usd: 0, per: 'day' } },
      }),
    ).toThrow();
    expect(() =>
      OrgDefSchema.parse({
        name: 'alpha',
        roles: [{ id: 'lead' }],
        run_config: { budget_window: { usd: 10, per: 'year' } },
      }),
    ).toThrow();
  });
});

describe('checkBudgetWindow', () => {
  let cwd: string;
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const NOW = 1_750_000_000_000;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'orgrt-budget-window-'));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeHistory(org: string, rows: Array<{ startedAt?: number; endedAt?: number; totalCostUsd: number | null }>) {
    const dir = join(cwd, '.monomind', 'orgs', org);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'history.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  }

  it('computes rolling window durations for day, week, and month', () => {
    expect(budgetWindowMs('day')).toBe(DAY);
    expect(budgetWindowMs('week')).toBe(7 * DAY);
    expect(budgetWindowMs('month')).toBe(30 * DAY);
  });

  it('sums only runs within the rolling window and ignores older runs', () => {
    writeHistory('alpha', [
      { endedAt: NOW - 2 * DAY, totalCostUsd: 50 }, // outside 1-day window
      { endedAt: NOW - 6 * HOUR, totalCostUsd: 3.5 },
      { endedAt: NOW - 1 * HOUR, totalCostUsd: 4.0 },
      { endedAt: NOW - 30 * 60_000, totalCostUsd: null },
    ]);

    const cfg: BudgetWindowConfig = { usd: 10, per: 'day' };
    const res = checkBudgetWindow(cwd, 'alpha', cfg, NOW);
    expect(res.allowed).toBe(true);
    expect(res.spentUsd).toBeCloseTo(7.5, 5);
  });

  it('counts a resumed run once: its latest summary holds the whole cost', () => {
    writeHistory('alpha', [
      { run: 'r1', endedAt: NOW - 2 * HOUR, totalCostUsd: 4 },
      { run: 'r1', endedAt: NOW - 1 * HOUR, totalCostUsd: 6 },
    ] as never);
    expect(checkBudgetWindow(cwd, 'alpha', { usd: 10, per: 'day' }, NOW).spentUsd).toBe(6);
  });

  it('refuses when rolling window spend meets or exceeds usd cap', () => {
    writeHistory('alpha', [
      { endedAt: NOW - 5 * DAY, totalCostUsd: 12 },
      { endedAt: NOW - 2 * DAY, totalCostUsd: 8.5 },
    ]);

    const res = checkBudgetWindow(cwd, 'alpha', { usd: 20, per: 'week' }, NOW);
    expect(res.allowed).toBe(false);
    expect(res.spentUsd).toBeCloseTo(20.5, 5);
    expect(res.reason).toContain('budget_window');
    expect(res.reason).toContain('$20.50');
    expect(res.reason).toContain('$20.00');
    expect(res.reason).toContain('week');
  });
});

describe('runScheduledIteration budget_window enforcement', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'orgrt-sched-budget-'));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function setupOrg(org: string, budgetWindow?: BudgetWindowConfig, spentUsd = 0) {
    const orgsDir = join(cwd, '.monomind', 'orgs');
    mkdirSync(join(orgsDir, org), { recursive: true });
    writeFileSync(
      join(orgsDir, `${org}.json`),
      JSON.stringify({
        name: org,
        roles: [{ id: 'lead' }],
        ...(budgetWindow ? { run_config: { budget_window: budgetWindow } } : {}),
      }),
    );
    if (spentUsd > 0) {
      writeFileSync(
        join(orgsDir, org, 'history.jsonl'),
        `${JSON.stringify({ endedAt: Date.now() - 60_000, totalCostUsd: spentUsd })}\n`,
      );
    }
  }

  function makeFakeDaemon() {
    const startOrg = vi.fn(async () => {});
    const stopOrg = vi.fn(async () => {});
    const daemon = {
      root: cwd,
      orgs: new Map(),
      startingOrgs: new Set(),
      restarting: new Set(),
      hasOrgDef: () => true,
      getOrg: () => undefined,
      startOrg,
      stopOrg,
    };
    return { daemon: daemon as never, startOrg, stopOrg };
  }

  it('skips starting the org and writes schedule-audit.jsonl when budget_window is exceeded', async () => {
    setupOrg('alpha', { usd: 5, per: 'day' }, 5.25);
    const { daemon, startOrg } = makeFakeDaemon();

    await runScheduledIteration(daemon, 'alpha', 60_000);

    expect(startOrg).not.toHaveBeenCalled();
    const audit = readFileSync(join(cwd, '.monomind', 'orgs', 'alpha', SCHEDULE_AUDIT_FILE), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(audit).toHaveLength(1);
    expect(audit[0].event).toBe('scheduled-start-refused');
    expect(audit[0].msg).toContain('budget_window');
  });

  it('starts the org normally when under budget_window', async () => {
    setupOrg('alpha', { usd: 5, per: 'day' }, 2.0);
    const { daemon, startOrg } = makeFakeDaemon();

    await runScheduledIteration(daemon, 'alpha', 60_000);

    expect(startOrg).toHaveBeenCalledTimes(1);
  });
});
