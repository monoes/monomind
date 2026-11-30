import type { MonographDb } from '../storage/db.js';
import {
  CREATE_NODE_BODIES,
  CREATE_NODE_BODIES_FTS,
  CREATE_NODE_SUMMARIES_FTS,
  FTS_SYNC_TRIGGERS,
} from '../storage/schema.js';
import { ALLOWED_RELATIONS } from './phases/llm-extract.js';

/**
 * Node properties that annotators and enrichment tools write outside the
 * pipeline; no build can derive them again.
 */
const ENRICHMENT_KEYS = [
  'summary',
  'ua_type',
  'complexity',
  'layer',
  'codeowners',
  'reachabilityRole',
  'cyclomaticComplexity',
  'cognitiveComplexity',
  'crapScore',
  'maintainabilityIndex',
];

function readEnrichment(db: MonographDb): { id: string; patch: string }[] {
  // Sections take their properties from the document's frontmatter: always re-read.
  const rows = db
    .prepare(
      `SELECT id, properties FROM nodes
       WHERE properties IS NOT NULL AND label != 'Section' AND json_valid(properties)`,
    )
    .all() as { id: string; properties: string }[];
  return rows.flatMap(({ id, properties }) => {
    const props = (JSON.parse(properties) ?? {}) as Record<string, unknown>;
    const kept = ENRICHMENT_KEYS.filter((k) => props[k] !== undefined).map((k) => [k, props[k]]);
    return kept.length > 0 ? [{ id, patch: JSON.stringify(Object.fromEntries(kept)) }] : [];
  });
}

/**
 * Empties the stored graph, inside the build's transaction, so that every build
 * writes onto the same blank graph as a build into an empty database (#871).
 * Nothing can survive a deleted file, a changed extractor, an interrupted build
 * or a narrowed scope; readers keep the previous graph until the commit.
 *
 * Two things the phases cannot reproduce are carried over, unless `force`:
 * enrichment properties (restored by the returned function, to the nodes that
 * still exist) and, while documents are in scope, LLM-inferred relations between
 * concepts.
 *
 * The name index is not maintained while the phases write: the returned function,
 * to be called after them, fills it in one pass (several times cheaper than the
 * per-row triggers, #881) and restores the triggers.
 */
export function resetGraph(
  db: MonographDb,
  options: { force?: boolean; codeOnly?: boolean },
): () => void {
  const enrichment = options.force ? [] : readEnrichment(db);

  const inferred = [...ALLOWED_RELATIONS].map((r) => `'${r}'`).join(',');
  const keep =
    options.force || options.codeOnly
      ? ''
      : `WHERE id NOT IN (
           SELECT e.id FROM edges e
           JOIN nodes s ON s.id = e.source_id AND s.label = 'Concept'
           JOIN nodes t ON t.id = e.target_id AND t.label = 'Concept'
           WHERE e.relation IN (${inferred}))`;
  db.exec(`DELETE FROM edges ${keep}`);
  for (const event of ['insert', 'delete', 'update']) {
    db.exec(`DROP TRIGGER IF EXISTS nodes_fts_${event}`);
  }
  db.exec(
    `DELETE FROM nodes WHERE id NOT IN
       (SELECT source_id FROM edges UNION SELECT target_id FROM edges)`,
  );
  db.exec('DELETE FROM communities');
  // Deleting an FTS5 table's rows only adds delete markers, which piled up with
  // every rebuild; a new table starts as small as in a first build (#881).
  db.exec('DROP TABLE IF EXISTS node_summaries_fts');
  db.exec(CREATE_NODE_SUMMARIES_FTS);
  // The body index likewise; a build also needs it when its migration still waits.
  db.exec('DROP TABLE IF EXISTS node_bodies_fts');
  db.exec('DROP TABLE IF EXISTS node_bodies');
  db.exec(CREATE_NODE_BODIES);
  db.exec(CREATE_NODE_BODIES_FTS);

  return () => {
    const restore = db.prepare(
      `UPDATE nodes SET properties = json_patch(COALESCE(properties, '{}'), ?) WHERE id = ?`,
    );
    for (const { id, patch } of enrichment) restore.run(patch, id);
    db.exec("INSERT INTO nodes_fts(nodes_fts) VALUES ('rebuild')");
    db.exec(FTS_SYNC_TRIGGERS);
  };
}
