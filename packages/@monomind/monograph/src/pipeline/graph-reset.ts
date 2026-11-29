import type { MonographDb } from '../storage/db.js';
import { FTS_SYNC_TRIGGERS } from '../storage/schema.js';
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
  // Rebuilding the name index once is far cheaper than the per-row delete trigger.
  db.exec('DROP TRIGGER IF EXISTS nodes_fts_delete');
  db.exec(
    `DELETE FROM nodes WHERE id NOT IN
       (SELECT source_id FROM edges UNION SELECT target_id FROM edges)`,
  );
  db.exec("INSERT INTO nodes_fts(nodes_fts) VALUES ('rebuild')");
  db.exec(FTS_SYNC_TRIGGERS);
  db.exec('DELETE FROM communities');

  return () => {
    const restore = db.prepare(
      `UPDATE nodes SET properties = json_patch(COALESCE(properties, '{}'), ?) WHERE id = ?`,
    );
    for (const { id, patch } of enrichment) restore.run(patch, id);
  };
}
