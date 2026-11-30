/**
 * The body lane of lexical search (#886): for a question (not a single name),
 * what the symbols' bodies say is fused with the name-and-summary ranking.
 */

import type Database from 'better-sqlite3';
import { bodySearch } from '../storage/body-search.js';
import type { LabelFilter } from '../storage/fts-store-search.js';
import type { GraphSearchResult } from './hybrid-query.js';

const RRF_K = 60;
/** A match on names and summaries counts twice as much as one in a body. */
const BODY_WEIGHT = 0.5;
/** A variable the module keeps to itself is rarely the answer to a question. */
const PRIVATE_VARIABLE_FACTOR = 0.3;
/**
 * The best body matches rank no lower than a name match in this place, so code
 * that only its body describes still reaches a short result list.
 */
const FLOORED_BODY_HITS = 2;
const FLOOR_PLACE = 5;

/** A single token is a name being looked up; bodies would only add its mentions. */
const isQuestion = (query: string): boolean => /\s/.test(query);

/**
 * Reciprocal-rank fusion of `ranked` (best first) with the body matches. Without
 * body matches the ranking and its scores are returned as they came.
 * `mayLead` picks the hits the floor applies to (not ones demoted afterwards).
 */
export function addBodyLane(
  db: Database.Database,
  query: string,
  ranked: GraphSearchResult[],
  limit: number,
  mayLead: (hit: { label: string; filePath: string | null }) => boolean,
  label?: LabelFilter,
): GraphSearchResult[] {
  if (!isQuestion(query)) return ranked;
  const bodies = bodySearch(db, query, Math.max(limit * 2, 20), label);
  if (bodies.length === 0) return ranked;
  // 1 for the first place of a lane, falling off slowly after it.
  const place = (i: number): number => (RRF_K + 1) / (RRF_K + i + 1);
  const fused = new Map(ranked.map((hit, i) => [hit.id, { ...hit, relevance: place(i) }]));
  bodies.forEach(({ rank: _rank, ...row }, i) => {
    const score = BODY_WEIGHT * place(i);
    const hit = fused.get(row.id);
    if (hit) hit.relevance += score;
    else fused.set(row.id, { ...row, relevance: score, matchStrategy: 'fts' });
  });
  for (const row of bodies.filter(mayLead).slice(0, FLOORED_BODY_HITS)) {
    const hit = fused.get(row.id) as GraphSearchResult;
    hit.relevance = Math.max(hit.relevance, place(FLOOR_PLACE));
  }
  return [...fused.values()];
}

/** Scales down variables that are not exported, for questions only. */
export function demotePrivateVariables(
  db: Database.Database,
  query: string,
  hits: GraphSearchResult[],
): GraphSearchResult[] {
  if (!isQuestion(query)) return hits;
  const isPrivate = db.prepare('SELECT 1 FROM nodes WHERE id = ? AND is_exported = 0');
  for (const hit of hits) {
    if (hit.label === 'Variable' && isPrivate.get(hit.id)) {
      hit.relevance *= PRIVATE_VARIABLE_FACTOR;
    }
  }
  return hits;
}
