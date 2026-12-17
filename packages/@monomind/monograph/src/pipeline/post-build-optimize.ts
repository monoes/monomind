/**
 * What a build does to the database once it has committed (#881): merge the
 * full-text indexes after a large change, and give the query planner statistics.
 */
import type { MonographDb } from '../storage/db.js';

/** The full-text indexes a build writes, the trigram name index first. */
export const FTS_TABLES = ['nodes_fts', 'node_summaries_fts', 'node_bodies_fts'] as const;

/**
 * Nodes added plus removed that make a build worth an FTS5 `optimize`, which
 * rewrites each index into one segment (seconds on a large graph). A smaller
 * change leaves the indexes as the build made them.
 */
export const FTS_OPTIMIZE_MIN_CHANGED_ROWS = 2_000;

const PREVIOUS_IDS = 'temp.build_previous_node_ids';

/**
 * Remembers which nodes the graph holds now, so that {@link NodeChanges.count}
 * can say how many a build added and removed. Call it before the build empties
 * the graph.
 */
export function trackNodeChanges(db: MonographDb): NodeChanges {
  db.exec(`DROP TABLE IF EXISTS ${PREVIOUS_IDS}`);
  db.exec(
    `CREATE TABLE ${PREVIOUS_IDS} (id TEXT PRIMARY KEY) WITHOUT ROWID;
     INSERT INTO ${PREVIOUS_IDS} SELECT id FROM nodes`,
  );
  return {
    count() {
      const row = db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM nodes WHERE id NOT IN (SELECT id FROM ${PREVIOUS_IDS})) +
             (SELECT COUNT(*) FROM ${PREVIOUS_IDS} WHERE id NOT IN (SELECT id FROM nodes)) AS n`,
        )
        .get() as { n: number };
      return row.n;
    },
  };
}

export interface NodeChanges {
  /** Nodes added plus nodes removed since {@link trackNodeChanges}. */
  count(): number;
}

/**
 * To run on the build's connection after its commit, before it closes. `PRAGMA
 * optimize` analyzes every table, over a bounded sample, so that the planner
 * picks the file-path index; the full-text indexes are merged only when
 * `changedRows` reaches `threshold`. A failure here never fails a build whose
 * graph is already stored.
 */
export function optimizeAfterBuild(
  db: Pick<MonographDb, 'exec' | 'pragma'>,
  changedRows: number,
  threshold = FTS_OPTIMIZE_MIN_CHANGED_ROWS,
): { ftsOptimized: boolean } {
  let ftsOptimized = false;
  if (changedRows >= threshold) {
    for (const table of FTS_TABLES) {
      try {
        db.exec(`INSERT INTO ${table}(${table}) VALUES ('optimize')`);
        ftsOptimized = true;
      } catch {
        /* a table this database does not have, or one that cannot be merged */
      }
    }
  }
  try {
    db.pragma('analysis_limit = 1000');
    db.pragma('optimize(0x10002)');
  } catch {
    /* statistics are an optimisation only */
  }
  return { ftsOptimized };
}
