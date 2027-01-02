import {
  COMPILER_CALL_REASON,
  COMPILER_REF_REASON,
  resolveWithTypeScript,
  type TsCompilerReport,
} from '../../compiler/resolve.js';
import { rowToEdge } from '../../storage/edge-store.js';
import type { MonographEdge } from '../../types.js';
import type { PipelinePhase } from '../types.js';

export interface TsCompilerPhaseOutput {
  ran: boolean;
  report?: TsCompilerReport;
  addedEdges: MonographEdge[];
  upgradedEdgeIds: Set<string>;
}

/**
 * Optional TypeScript compiler-backed edge resolution phase (#891).
 *
 * Runs after all heuristic code-resolution phases and before derived phases
 * (`communities`, `processes`, `god-nodes`, `surprises`, `suggest`, `tests-edges`)
 * so every downstream consumer sees compiler-added and compiler-confirmed edges.
 * No-ops immediately when `ctx.options.compilerResolution` is not enabled.
 */
export const tsCompilerPhase: PipelinePhase<TsCompilerPhaseOutput> = {
  name: 'ts-compiler',
  deps: [
    'structure',
    'parse',
    'cross-file',
    'wildcard-synthesis',
    'import-resolver',
    'scope-resolution',
    'bridge-resolver',
    'mro',
  ],
  async execute(ctx) {
    if (!ctx.options.compilerResolution) {
      return { ran: false, addedEdges: [], upgradedEdgeIds: new Set() };
    }

    ctx.onProgress({ phase: 'ts-compiler', message: 'running TypeScript compiler pass' });
    const report = await resolveWithTypeScript(ctx.db, ctx.repoPath, {
      onWarning: (msg) => ctx.onProgress({ phase: 'warning', message: msg }),
    });

    let addedEdges: MonographEdge[] = [];
    const upgradedEdgeIds = new Set<string>();
    if (report.available) {
      if (report.addedCalls > 0 || report.addedReferences > 0) {
        const rows = ctx.db
          .prepare('SELECT * FROM edges WHERE reason IN (?, ?)')
          .all(COMPILER_CALL_REASON, COMPILER_REF_REASON) as Record<string, unknown>[];
        addedEdges = rows.map(rowToEdge);
      }
      if (report.upgraded > 0) {
        const rows = ctx.db
          .prepare(
            `SELECT id FROM edges
             WHERE evidence LIKE '%"kind":"compiler"%'
               AND confidence = 'EXTRACTED'
               AND (reason IS NULL OR reason NOT IN (?, ?))`,
          )
          .all(COMPILER_CALL_REASON, COMPILER_REF_REASON) as Array<{ id: string }>;
        for (const r of rows) upgradedEdgeIds.add(r.id);
      }
    }

    ctx.onProgress({
      phase: 'ts-compiler',
      message: report.available
        ? `confirmed ${report.confirmed}, added ${report.addedCalls} calls / ${report.addedReferences} refs in ${(report.durationMs / 1000).toFixed(1)}s`
        : `skipped (${report.unavailableReason ?? 'typescript unavailable'})`,
    });

    return { ran: true, report, addedEdges, upgradedEdgeIds };
  },
};
