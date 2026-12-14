import type Database from 'better-sqlite3';
import type { EvidenceEntry, MonographEdge } from '../types.js';
import { safeJsonParse } from './utils.js';

const EDGE_COLUMNS = `INTO edges (id, source_id, target_id, relation, confidence, confidence_score, reason, evidence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * Writes edges as INSERT OR REPLACE does: a repeated id replaces the stored row.
 * Each row is tried with INSERT OR IGNORE first and replaced only when that
 * wrote nothing. With foreign keys on, SQLite runs INSERT OR REPLACE (and an
 * upsert) several times slower than a plain insert even when no row conflicts:
 * about 8 s against 1 s for this repository's 180,000 edges (#881). OR IGNORE
 * does not cover foreign keys, so a dangling edge still fails.
 */
export function insertEdges(db: Database.Database, edges: MonographEdge[]): void {
  if (edges.length === 0) return;
  // Prepare once and reuse across all rows — avoids N redundant prepare calls
  const add = db.prepare(`INSERT OR IGNORE ${EDGE_COLUMNS}`);
  const replace = db.prepare(`INSERT OR REPLACE ${EDGE_COLUMNS}`);
  const insertMany = db.transaction((rows: MonographEdge[]) => {
    for (const e of rows) {
      const values = [
        e.id,
        e.sourceId,
        e.targetId,
        e.relation,
        e.confidence,
        e.confidenceScore,
        e.reason ?? null,
        e.evidence != null ? JSON.stringify(e.evidence) : null,
      ];
      if (add.run(...values).changes === 0) replace.run(...values);
    }
  });
  insertMany(edges);
}

export function insertEdge(db: Database.Database, edge: MonographEdge): void {
  insertEdges(db, [edge]);
}

/**
 * SQL predicate: edge row `e` is not a guessed call, one resolved from the name
 * alone (#874). Impact, context and the derived edges follow only the rest.
 *
 * A query by `source_id` must write its relation test as `+relation`: with this
 * predicate SQLite otherwise walks every edge of that relation for each source.
 */
export const resolvedEdgeSql = (e = 'edges'): string =>
  `NOT (${e}.relation = 'CALLS' AND ${e}.confidence = 'AMBIGUOUS')`;

/** Batch-fetch edges for multiple source IDs using a single SQL IN query. Batches at 50 IDs. */
export function getEdgesForSources(db: Database.Database, sourceIds: string[]): MonographEdge[] {
  if (sourceIds.length === 0) return [];
  const BATCH = 50;
  const results: MonographEdge[] = [];
  for (let i = 0; i < sourceIds.length; i += BATCH) {
    const chunk = sourceIds.slice(i, i + BATCH);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT * FROM edges WHERE source_id IN (${placeholders})`)
      .all(...chunk) as Record<string, unknown>[];
    for (const row of rows) results.push(rowToEdge(row));
  }
  return results;
}

export function getEdgesForSource(db: Database.Database, sourceId: string): MonographEdge[] {
  const rows = db.prepare('SELECT * FROM edges WHERE source_id = ?').all(sourceId) as Record<
    string,
    unknown
  >[];
  return rows.map(rowToEdge);
}

export function getEdgesForTarget(db: Database.Database, targetId: string): MonographEdge[] {
  const rows = db.prepare('SELECT * FROM edges WHERE target_id = ?').all(targetId) as Record<
    string,
    unknown
  >[];
  return rows.map(rowToEdge);
}

/**
 * Delete every edge that touches a node belonging to `filePath`, on either end.
 * Must be called BEFORE the corresponding nodes are deleted (the subselects need
 * the file's nodes to still exist to identify which edges to remove) — e.g.
 * `deleteEdgesForFile` then `deleteNodesForFile`, never the reverse.
 */
export function deleteEdgesForFile(db: Database.Database, filePath: string): void {
  db.prepare(`DELETE FROM edges WHERE source_id IN (SELECT id FROM nodes WHERE file_path = ?)`).run(
    filePath,
  );
  db.prepare(`DELETE FROM edges WHERE target_id IN (SELECT id FROM nodes WHERE file_path = ?)`).run(
    filePath,
  );
}

export function countEdges(db: Database.Database): number {
  const row = db.prepare('SELECT COUNT(*) as n FROM edges').get() as { n: number };
  return row.n;
}

export function rowToEdge(row: Record<string, unknown>): MonographEdge {
  return {
    id: row.id as string,
    sourceId: row.source_id as string,
    targetId: row.target_id as string,
    relation: row.relation as MonographEdge['relation'],
    confidence: row.confidence as MonographEdge['confidence'],
    confidenceScore: row.confidence_score as number,
    reason: row.reason as string | undefined,
    evidence: safeJsonParse<EvidenceEntry[] | undefined>(row.evidence as string | null, undefined),
  };
}
