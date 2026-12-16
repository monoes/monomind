/**
 * Monomind Tokens Command
 * Token usage tracking and visualization — powered by token-tracker.cjs
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { monomindDir } from '../utils/setup-dir.mjs';

function getTrackerPath(): string | null {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  // The CLI package ships its own copy of token-tracker.cjs at the package
  // root: from dist/src/commands/tokens.js, that's 3 levels up
  // (dist/src/commands -> dist/src -> dist -> package root), then
  // .claude/helpers/token-tracker.cjs. Verified empirically — do not "fix"
  // this by guessing a different depth without re-checking the build output.
  const bundled = join(__dirname, '..', '..', '..', '.claude', 'helpers', 'token-tracker.cjs');
  if (existsSync(bundled)) return bundled;

  // Fall back to a copy in the user's own project (e.g. a stripped install
  // that dropped .claude/helpers, or a monorepo checkout like this one where
  // the user's cwd has its own tracker copy).
  const cwdCopy = join(process.cwd(), '.claude', 'helpers', 'token-tracker.cjs');
  if (existsSync(cwdCopy)) return cwdCopy;

  return null;
}

function loadTracker() {
  const trackerPath = getTrackerPath();
  if (!trackerPath) {
    throw new Error(
      'token-tracker.cjs not found (checked bundled package copy and cwd/.claude/helpers)',
    );
  }
  const require = createRequire(import.meta.url);
  return require(trackerPath);
}

const VALID_PERIODS = new Set(['today', 'week', '30days', 'month']);
function validatePeriod(raw: unknown): string {
  const s = typeof raw === 'string' ? raw : 'today';
  return VALID_PERIODS.has(s) ? s : 'today';
}

const dashboardSubcommand: Command = {
  name: 'dashboard',
  description: 'Launch interactive token usage dashboard',
  options: [
    {
      name: 'period',
      short: 'p',
      type: 'string',
      description: 'Time period: today|week|30days|month',
      default: 'today',
    },
    {
      name: 'no-interactive',
      type: 'boolean',
      description: 'Render once and exit',
      default: false,
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const period = validatePeriod(ctx.flags.period);
    const noInteractive = ctx.flags['no-interactive'] as boolean;
    try {
      const tracker = loadTracker();
      if (noInteractive) {
        tracker.renderDashboard(period);
      } else {
        tracker.runInteractive();
      }
      return { success: true };
    } catch (err) {
      output.error(
        `Token tracker not available: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { success: false, message: 'Token tracker unavailable' };
    }
  },
};

const summarySubcommand: Command = {
  name: 'summary',
  description: 'Show token usage summary for a period',
  options: [
    {
      name: 'period',
      short: 'p',
      type: 'string',
      description: 'Time period: today|week|30days|month',
      default: 'today',
    },
    { name: 'json', type: 'boolean', description: 'Output as JSON', default: false },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const period = validatePeriod(ctx.flags.period);
    const asJson = ctx.flags.json as boolean;
    try {
      const tracker = loadTracker();
      const range = tracker.getDateRange(period);
      const projects = tracker.parseAllSessions(range.start, range.end);

      if (asJson) {
        output.writeln(JSON.stringify(projects, null, 2));
        return { success: true, data: projects };
      }

      const totalCost = projects.reduce(
        (s: number, p: { totalCost: number }) => s + p.totalCost,
        0,
      );
      const totalCalls = projects.reduce(
        (s: number, p: { totalApiCalls: number }) => s + p.totalApiCalls,
        0,
      );

      output.writeln('');
      output.writeln(`Token Usage — ${period}`);
      output.writeln('─'.repeat(50));
      output.writeln(`Total Cost:  ${tracker.fmt$(totalCost)}`);
      output.writeln(`API Calls:   ${totalCalls}`);
      output.writeln(`Projects:    ${projects.length}`);
      output.writeln('');

      for (const p of projects.slice(0, 10) as Array<{
        projectPath: string;
        totalCost: number;
        totalApiCalls: number;
      }>) {
        const name = p.projectPath.split('/').pop() || p.projectPath;
        output.writeln(
          `  ${name.padEnd(30)} ${tracker.fmt$(p.totalCost).padStart(10)}  ${p.totalApiCalls} calls`,
        );
      }
      output.writeln('');

      return { success: true, data: { totalCost, totalCalls, projects } };
    } catch (err) {
      output.error(
        `Token tracker not available: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { success: false, message: 'Token tracker unavailable' };
    }
  },
};

const todaySubcommand: Command = {
  name: 'today',
  description: 'Quick today/month token usage summary',
  options: [],
  action: async (_ctx: CommandContext): Promise<CommandResult> => {
    try {
      const tracker = loadTracker();
      const summary = tracker.quickSummary();
      output.writeln(summary || 'No token data available for today.');
      return { success: true };
    } catch (err) {
      output.error(
        `Token tracker not available: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { success: false };
    }
  },
};

const leanDeltaSubcommand: Command = {
  name: 'lean-delta',
  description: 'Compare token cost: sessions with monolean active vs without',
  options: [],
  action: async (_ctx: CommandContext): Promise<CommandResult> => {
    try {
      const { join: pathJoin } = await import('node:path');
      const { readdirSync, readFileSync } = await import('node:fs');

      // Locate capture directory relative to the invoking project (cwd),
      // matching how the rest of the CLI resolves `.monomind` paths.
      const projectRoot = process.cwd();
      const captureDir = pathJoin(monomindDir(projectRoot), 'capture');

      // Load all run capture logs
      const snapshots: Array<{
        leanMode?: string;
        cost_usd?: number;
        tokens_in?: number;
        tokens_out?: number;
      }> = [];
      try {
        const orgsDir = pathJoin(monomindDir(projectRoot), 'orgs');
        const orgEntries = readdirSync(orgsDir, { withFileTypes: true });
        for (const org of orgEntries) {
          if (!org.isDirectory()) continue;
          const runsDir = pathJoin(orgsDir, org.name, 'runs');
          try {
            const runFiles = readdirSync(runsDir).filter((f) => f.endsWith('-captures.jsonl'));
            for (const rf of runFiles) {
              const lines = readFileSync(pathJoin(runsDir, rf), 'utf8').split('\n').filter(Boolean);
              for (const line of lines) {
                try {
                  snapshots.push(JSON.parse(line));
                } catch {
                  /* skip */
                }
              }
            }
          } catch {
            /* no runs dir */
          }
        }
      } catch {
        /* no orgs dir */
      }

      // Also check snap files in capture dir for leanMode field
      try {
        const snapFiles = readdirSync(captureDir).filter(
          (f) => f.startsWith('snap-') && f.endsWith('.json'),
        );
        for (const sf of snapFiles) {
          try {
            snapshots.push(JSON.parse(readFileSync(pathJoin(captureDir, sf), 'utf8')));
          } catch {
            /* skip */
          }
        }
      } catch {
        /* no capture dir */
      }

      const lean = snapshots.filter(
        (s) => s.leanMode && s.leanMode !== 'off' && s.cost_usd != null,
      );
      const normal = snapshots.filter(
        (s) => (!s.leanMode || s.leanMode === 'off') && s.cost_usd != null,
      );

      if (lean.length < 3 || normal.length < 3) {
        output.writeln('Not enough data yet. Need 3+ sessions in each group.');
        output.writeln(`Current: ${lean.length} lean sessions, ${normal.length} normal sessions.`);
        return { success: true };
      }

      const avg = (arr: typeof snapshots) =>
        arr.reduce((s, x) => s + (x.cost_usd || 0), 0) / arr.length;
      const leanAvg = avg(lean);
      const normalAvg = avg(normal);
      const delta = (((leanAvg - normalAvg) / normalAvg) * 100).toFixed(1);
      const sign = leanAvg <= normalAvg ? '' : '+';

      output.writeln('');
      output.writeln('Monolean Token Delta');
      output.writeln('─'.repeat(50));
      output.writeln(
        `Sessions with monolean: ${lean.length.toString().padStart(4)}   avg cost: $${leanAvg.toFixed(4)}`,
      );
      output.writeln(
        `Sessions without:       ${normal.length.toString().padStart(4)}   avg cost: $${normalAvg.toFixed(4)}`,
      );
      output.writeln(`delta: ${sign}${delta}%`);
      output.writeln('');

      return {
        success: true,
        data: {
          leanSessions: lean.length,
          normalSessions: normal.length,
          leanAvg,
          normalAvg,
          deltaPct: parseFloat(delta),
        },
      };
    } catch (err) {
      output.error(`lean-delta error: ${err instanceof Error ? err.message : String(err)}`);
      return { success: false };
    }
  },
};

export const tokensCommand: Command = {
  name: 'tokens',
  description: 'Token usage tracking and cost visualization',
  subcommands: [dashboardSubcommand, summarySubcommand, todaySubcommand, leanDeltaSubcommand],
};

export default tokensCommand;
