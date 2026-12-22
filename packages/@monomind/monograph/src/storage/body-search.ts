// ── Full-text search over symbol bodies (#886) ───────────────────────────────

import type Database from 'better-sqlite3';
import type { BodyChunk } from '../search/body-chunks.js';
import { indexTerms, queryBodyTerms } from '../search/identifier-terms.js';
import { SYMBOL_NODE_LABELS } from '../types.js';
import { NOT_ANONYMOUS_CLOSURE_SQL } from './anonymous-closure.js';
import { type FtsResult, type LabelFilter, labelClause } from './fts-store-search.js';

/** bm25() weights of the name, summary and body columns. */
const WEIGHTS = [2, 1, 1] as const;

/** Only symbols and files have bodies; a search of other labels need not run. */
const hasBodies = (label: string): boolean =>
  label === 'File' || SYMBOL_NODE_LABELS.has(label as never);

/** Empties the body index and returns the function that fills it again, chunk by chunk. */
export function resetBodyIndex(
  db: Database.Database,
): (chunk: BodyChunk, name: string, summary: string) => void {
  db.exec("INSERT INTO node_bodies_fts(node_bodies_fts) VALUES ('delete-all')");
  db.exec('DELETE FROM node_bodies');
  const row = db.prepare('INSERT INTO node_bodies (node_id) VALUES (?)');
  const text = db.prepare(
    'INSERT INTO node_bodies_fts (rowid, name, summary, body) VALUES (?, ?, ?, ?)',
  );
  return (chunk, name, summary) => {
    const body = indexTerms(chunk.text);
    if (!body) return;
    const { lastInsertRowid } = row.run(chunk.nodeId);
    text.run(lastInsertRowid, indexTerms(name), summary, body);
  };
}

/**
 * Nodes whose body matches the query's terms (OR-ed, BM25 over the columns),
 * best chunk per node. Returns `[]` for queries with fewer than two terms — one
 * word is a name lookup — and for an index built before bodies were indexed.
 */
export function bodySearch(
  db: Database.Database,
  query: string,
  limit: number,
  label?: LabelFilter,
): FtsResult[] {
  const terms = queryBodyTerms(query);
  if (terms.length < 2 || (label && ![label].flat().some(hasBodies))) return [];
  const match = terms.map((t) => `"${t}"`).join(' OR ');
  const lc = label ? labelClause(label) : { sql: '', params: [] };
  const sql = `
    SELECT n.id, n.name, n.norm_label, n.file_path, n.label, n.start_line, n.end_line,
           node_bodies_fts.rank AS rank
    FROM node_bodies_fts
    JOIN node_bodies b ON b.rowid = node_bodies_fts.rowid
    JOIN nodes n ON n.id = b.node_id
    WHERE node_bodies_fts MATCH ? AND node_bodies_fts.rank MATCH 'bm25(${WEIGHTS.join(', ')})'
      AND ${NOT_ANONYMOUS_CLOSURE_SQL}${lc.sql}
    ORDER BY node_bodies_fts.rank, n.id`;
  const found = new Map<string, FtsResult>();
  try {
    const rows = db.prepare(sql).iterate(match, ...lc.params);
    // Best first, so a node's first chunk is its best one.
    for (const r of rows as Iterable<Record<string, unknown>>) {
      if (found.size >= limit) break;
      if (found.has(r.id as string)) continue;
      found.set(r.id as string, {
        id: r.id as string,
        name: r.name as string,
        normLabel: r.norm_label as string,
        filePath: (r.file_path as string | null) ?? null,
        label: r.label as string,
        rank: r.rank as number,
        startLine: (r.start_line as number | null) ?? null,
        endLine: (r.end_line as number | null) ?? null,
      });
    }
  } catch (err) {
    if (!/no such table/.test(String(err))) throw err;
  }
  return [...found.values()];
}
