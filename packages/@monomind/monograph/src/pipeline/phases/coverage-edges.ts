import { type CoverageSummary, ingestCoverage } from '../../test-impact/coverage-ingest.js';
import type { PipelinePhase } from '../types.js';

/**
 * Adds `TESTS` edges from the per-test coverage reports, if there are any, after
 * `tests-edges` has rebuilt the static ones. Records what was read, and what was
 * stale, under `test_coverage` in `index_meta`.
 */
export const coverageEdgesPhase: PipelinePhase<CoverageSummary | null> = {
  name: 'coverage-edges',
  deps: ['tests-edges'],
  async execute(ctx) {
    const summary = ingestCoverage(ctx.db, ctx.repoPath);
    if (!summary) {
      ctx.db.prepare("DELETE FROM index_meta WHERE key = 'test_coverage'").run();
      return null;
    }
    ctx.db
      .prepare("INSERT OR REPLACE INTO index_meta VALUES ('test_coverage', ?)")
      .run(JSON.stringify(summary));
    if (summary.unmatched > 0) {
      ctx.onProgress({
        phase: 'warning',
        message: `Test coverage: ${summary.unmatched} of ${summary.reports} report(s) name no indexed test`,
      });
    }
    return summary;
  },
};
