/**
 * The cheap way to bring an existing graph up to date: sync the changed files,
 * then run the global phases the sync leaves behind, so that nothing is stale
 * afterwards. Held to what a forced full build leaves by
 * `__tests__/integration/incremental-full-equivalence.test.ts`.
 */
import { resolve } from 'node:path';
import { closeDb, openDb } from '../storage/db.js';
import { restoreTestEdgesOnOpenDb, runGlobalPhasesLocked } from './global-phases.js';
import { syncIncrementalLocked } from './incremental-sync.js';
import { readAllMerkleParseErrors } from './merkle.js';
import type { BuildOptions, BuildResult } from './orchestrator.js';
import type { PipelineOptions } from './types.js';

/** Null when the change needs a full build. Call under the build lock. */
export async function syncBuildLocked(
  repoPath: string,
  dbPath: string,
  fullOptions: PipelineOptions,
  options: BuildOptions,
): Promise<BuildResult | null> {
  const resolved = { ...fullOptions };
  let synced: BuildResult | null;
  try {
    synced = await syncIncrementalLocked(
      repoPath,
      dbPath,
      [],
      resolved,
      { ...options, deferGlobalPhases: true },
      // Global phases follow immediately below and run testsEdges + coverageEdges.
      { skipTestEdges: true },
    );
  } catch (err) {
    // The sync rolled back; the full build starts from the graph as it was.
    const reason = err instanceof Error ? err.message : String(err);
    options.onProgress?.({ phase: 'warning', message: `Incremental sync failed: ${reason}` });
    return null;
  }
  if (!synced) return null;

  // Also when no file changed: the commit and the settings still need recording.
  let finished: BuildResult;
  try {
    finished = await runGlobalPhasesLocked(repoPath, dbPath, resolved, options);
  } catch (err) {
    // Test phases were skipped during the sync above; restore them before rethrowing
    // so a failing global phase never leaves the graph without TESTS edges.
    if (synced.status === 'built') {
      const db = openDb(dbPath);
      try {
        await restoreTestEdgesOnOpenDb(db, resolve(repoPath), resolved, options);
      } finally {
        closeDb(db);
      }
    }
    throw err;
  }

  const db = openDb(dbPath);
  try {
    for (const message of readAllMerkleParseErrors(db)) {
      options.onProgress?.({ phase: 'warning', message });
    }
  } finally {
    closeDb(db);
  }
  if (synced.status !== 'built' || finished.status !== 'built') return finished;
  return {
    status: 'built',
    nodes: { before: synced.nodes.before, after: finished.nodes.after },
    edges: { before: synced.edges.before, after: finished.edges.after },
  };
}
