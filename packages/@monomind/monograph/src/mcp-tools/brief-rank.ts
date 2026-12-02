// ── How brief orders its entry points for a question (#890) ──────────────────

import type Database from 'better-sqlite3';
import type { GraphSearchResult } from '../search/hybrid-query.js';
import { mergeRanks } from '../search/rrf.js';
import { resolvedEdgeSql } from '../storage/edge-store.js';

/** Callers a function may have before what it gains shrinks (by the square root). */
const HUB_CALLERS = 10;
const MAX_CALLERS = 500;
const RRF_K = 60;
/** What the ranking by calls weighs against the search's own ranking. */
const CALLS_WEIGHT = 0.05;

/**
 * `hits` (best first) ranked by how much the other hits call them: a call from
 * a better hit counts for more, and a function called from everywhere gains
 * less. Hits no other hit calls are left out. One step over the candidates
 * only, with guessed calls ignored.
 */
export function calledByHits(
  db: Database.Database,
  hits: readonly GraphSearchResult[],
): GraphSearchResult[] {
  const worth = new Map(hits.map((hit, i) => [hit.id, 1 / (i + 1)]));
  const callers = db.prepare(
    `SELECT source_id AS id FROM edges e
     WHERE target_id = ? AND +relation = 'CALLS' AND ${resolvedEdgeSql('e')} LIMIT ${MAX_CALLERS}`,
  );
  return hits
    .map((hit) => {
      const from = callers.all(hit.id) as { id: string }[];
      const sum = from.reduce((total, { id }) => total + (worth.get(id) ?? 0), 0);
      return { hit, score: sum / Math.max(1, Math.sqrt(from.length / HUB_CALLERS)) };
    })
    .filter((ranked) => ranked.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((ranked) => ranked.hit);
}

/**
 * For a question (two words or more): reciprocal-rank fusion of the search
 * ranking with {@link calledByHits}, which weighs far less; `relevance` becomes
 * the fused score, 1 being first in both. A single name is a lookup and keeps
 * its ranking, as does a result with no calls among its hits.
 *
 * Measured on keyword search only: with embeddings the same fusion ranked worse,
 * so brief does not apply it there.
 */
export function rankByCallers(
  db: Database.Database,
  query: string,
  hits: GraphSearchResult[],
): GraphSearchResult[] {
  if (!/\s/.test(query.trim())) return hits;
  const called = calledByHits(db, hits);
  if (called.length === 0) return hits;
  const byId = new Map(hits.map((hit) => [hit.id, hit]));
  const list = (ranked: GraphSearchResult[]) => ranked.map(({ id }) => ({ id, score: 0 }));
  const best = (1 + CALLS_WEIGHT) / (RRF_K + 1);
  return mergeRanks(list(hits), list(called), RRF_K, CALLS_WEIGHT).map(({ id, score }) => ({
    ...(byId.get(id) as GraphSearchResult),
    relevance: score / best,
  }));
}
