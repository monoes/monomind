/**
 * Two things the product keeps to itself (and the guard that skips the semantic lane,
 * which is imported): the weight of the semantic ranking in
 * `searchGraphFused`, and the rule by which `evaluateRetrieval` says a hit is
 * the expected one. Both are copied here so that other weights and node-id
 * questions can be measured; `retrieve.ab.ts` and `parity.ab.ts` fail when a
 * copy and the shipped code disagree at the shipped settings.
 */

import { basename, extname } from 'node:path';
import type Database from 'better-sqlite3';
import type { SemanticHit } from '../../src/embeddings/store.js';
import { isIdentifierQuery, keywordIsConfident } from '../../src/search/fused-search.js';
import {
  AGENT_SCOPE_LABELS,
  CODE_SCOPE_LABELS,
  type GraphSearchOptions,
  type GraphSearchResult,
  searchGraph,
  TEST_FACTOR,
  TEST_INTENT,
  TEST_PATH,
} from '../../src/search/hybrid-query.js';
import type { Query } from './queries.js';

/** `WEIGHTS_NATURAL` is [1, 2]; identifier queries keep their shipped [2, 1]. */
export const SHIPPED_SEMANTIC_WEIGHT = 2;
const RRF_K = 60;
const PROTECTED_LEXICAL = 2;

/** 1-based rank of the first expected hit, or null. */
export function rankOf(hits: { id: string; name: string; filePath: string | null }[], q: Query) {
  const wanted = q.expect.map((e) => e.toLowerCase());
  const index = hits.findIndex((hit) => {
    if (q.nodeId) return hit.id === q.nodeId;
    const name = hit.name.toLowerCase();
    const path = (hit.filePath ?? '').toLowerCase();
    const file = basename(path);
    return wanted.some((w) => {
      if (name === w || file === w || basename(file, extname(file)) === w) return true;
      if (!w.includes('/')) return false;
      return `/${path}`.slice(0, path.length + 1 - extname(path).length).endsWith(`/${w}`);
    });
  });
  return index === -1 ? null : index + 1;
}

/** `searchGraphFused` for a semantic ranking already in hand, at another semantic weight. */
export function fuse(
  db: Database.Database,
  query: string,
  options: GraphSearchOptions & { limit: number },
  sem: SemanticHit[],
  semanticWeight: number,
): GraphSearchResult[] {
  const limit = options.limit;
  const q = query.trim();
  const lexical = searchGraph(db, q, { ...options, limit: Math.max(limit * 5, 50) });
  // The guard of `searchGraphFused` is shared, not copied: a confident keyword search skips the lane.
  if (sem.length === 0 || keywordIsConfident(q, lexical)) return lexical.slice(0, limit);
  const [wl, ws] = isIdentifierQuery(q) ? [2, 1] : [1, semanticWeight];
  const wantsTests = TEST_INTENT.test(q);
  const fused = new Map<string, { hit: GraphSearchResult; score: number }>();
  const add = (hit: GraphSearchResult, rank: number, weight: number): void => {
    const penalty = !wantsTests && hit.filePath && TEST_PATH.test(hit.filePath) ? TEST_FACTOR : 1;
    const entry = fused.get(hit.id) ?? { hit, score: 0 };
    entry.score += (weight * penalty) / (RRF_K + rank + 1);
    fused.set(hit.id, entry);
  };
  lexical.forEach((hit, i) => add(hit, i, wl));
  sem.forEach((s, i) => add({ ...s, relevance: 0, matchStrategy: 'semantic' }, i, ws));
  const ranked = [...fused.values()].sort((a, b) => b.score - a.score).map(({ hit }) => hit);
  const lower = q.toLowerCase();
  const exact = ranked.filter((r) => r.name.toLowerCase() === lower);
  const final = [...exact, ...ranked.filter((r) => r.name.toLowerCase() !== lower)].slice(0, limit);
  const present = new Set(final.map((r) => r.id));
  for (const hit of lexical.slice(0, PROTECTED_LEXICAL).filter((h) => !present.has(h.id))) {
    if (final.length >= limit) {
      if (final.length <= exact.length) break;
      final.pop();
    }
    final.push(hit);
  }
  return final;
}

/** The label filter `searchGraphFused` hands to the semantic search. */
export function semanticLabels(scope: GraphSearchOptions['scope']): readonly string[] | undefined {
  if (scope === 'code') return CODE_SCOPE_LABELS;
  if (scope === 'agents') return AGENT_SCOPE_LABELS;
  if (scope === 'docs') return ['Document'];
  return undefined;
}
