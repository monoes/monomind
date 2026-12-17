/**
 * Memory Bridge — one ranking from the vector and keyword results (#895).
 *
 * Each hit gets a rank score: its vector score and its keyword coverage,
 * weighted (score interpolation; on the retrieval gate's dev split it ranked
 * better with the real model than static reciprocal rank fusion). A hit the
 * vector path did not return (no vector, or under the floor) is given a low
 * assumed vector score, so it needs clearly better keyword evidence than an
 * embedded hit to rank above it. The reported `score` stays what the method
 * measured; the rank score orders results, also across stores.
 *
 * The constants are calibrated for gte-modernbert-base on the gate's dev split.
 */

import { DEFAULT_SEARCH_THRESHOLD } from './memory-bridge-core.js';
import type { KeywordMatches } from './memory-bridge-keyword.js';

/** Weight of the vector score in the rank score; keyword coverage has the rest. */
const DENSE_WEIGHT = 0.6;
/** Vector score assumed for a hit the vector path did not return: about what
 *  the model gives a weakly related text. */
const UNSCORED_DENSE = 0.5;
/** Cosine at which a document chunk counts as relevant although the query's
 *  words do not support it. The model scores unrelated English text up to
 *  about 0.52. */
const UNSUPPORTED_DOCUMENT_FLOOR = 0.55;
/** Query coverage that supports a document chunk under that cosine. */
const WORD_SUPPORT_COVERAGE = 0.2;

export interface SearchFloors {
  /** Minimum cosine of a vector hit. */
  semantic: number;
  /** Minimum query coverage of a keyword hit. */
  keyword: number;
  /** Minimum cosine of a vector hit without word support. */
  unsupported: number;
}

/** A caller's threshold applies to both methods; without one each has its own
 *  default, and documents must be supported by words or be clearly similar. */
export function searchFloors(namespace?: string, threshold?: number): SearchFloors {
  if (threshold !== undefined)
    return { semantic: threshold, keyword: threshold, unsupported: threshold };
  return {
    semantic: DEFAULT_SEARCH_THRESHOLD,
    keyword: DEFAULT_SEARCH_THRESHOLD,
    unsupported: namespace?.startsWith('knowledge:')
      ? UNSUPPORTED_DOCUMENT_FLOOR
      : DEFAULT_SEARCH_THRESHOLD,
  };
}

export type HitMethod = 'semantic' | 'keyword' | 'hybrid';

export interface SearchHit {
  id: string;
  key: string;
  content: string;
  /** What `method` measured: the (feedback-blended) cosine of a semantic or
   *  hybrid hit, the query coverage of a keyword hit, or the reranker's score. */
  score: number;
  namespace: string;
  provenance: string;
  tags: string[];
  method: HitMethod;
  /** Orders hits, within a store and across stores. */
  rankScore: number;
  /** The unblended cosine of a hit the vector path returned. */
  cosine?: number;
  /** Query coverage of the hit: the IDF-weighted share of the query's content
   *  words it contains, in [0,1]. */
  coverage: number;
  /** `lastUsedAt` of the underlying entry. */
  _lastUsed?: number;
}

export type VectorHit = Omit<SearchHit, 'method' | 'rankScore' | 'cosine' | 'coverage'> & {
  /** The unblended cosine, which the floors apply to. */
  cosine: number;
};

const rank = (dense: number, covered: number): number =>
  DENSE_WEIGHT * dense + (1 - DENSE_WEIGHT) * covered;

/**
 * Floors for putting a hit in a prompt (#900), on the evidence the hit was
 * found by: the unblended cosine of a hit the vector path returned (usage
 * feedback cannot raise it), or the query coverage of a hit found by its words
 * alone. Coverage is absolute, so the best hit of a weak search stays low.
 *
 * Both are calibrated on the retrieval gate's dev split (#893 corpus plus its
 * near misses): the lowest value no dev question without an answer reached,
 * cosine with gte-modernbert-base and coverage without a model. The model
 * scores near misses as high as answers, so few vector hits clear 0.79; see
 * doc/reports/knowledge-injection-floor-2026-12-09.md.
 */
export const INJECTION_FLOORS = { semantic: 0.79, keyword: 0.81 };

/**
 * The fused score of a hit as the rank formula gives it, with the unblended
 * cosine (usage feedback cannot raise it, as with the floors above) and the
 * query coverage; a hit the vector path did not return has the assumed vector
 * score.
 */
export function fusedScore(hit: { cosine?: number; coverage: number }): number {
  return rank(hit.cosine ?? UNSCORED_DENSE, hit.coverage);
}

/**
 * Floor of the opt-in fused-score gate (#900): a hit is put in a prompt only
 * when its fused score reaches it, whatever found the hit. Calibrated the way
 * the floors above are, on the retrieval gate's dev split with
 * gte-modernbert-base: the lowest value, rounded up to 0.01, that no dev
 * question without an answer reached (the best one, a near miss, scored
 * 0.7395). `scripts/calibrate-injection-gate.mjs` reproduces it and the
 * precision, recall and abstention it gives.
 *
 * A hit found by words alone scores at most 0.3 + 0.4 x coverage, under the
 * floor: it never clears.
 */
export const FUSED_INJECTION_FLOOR = 0.74;

export interface InjectionEvidence {
  /** The value the floor applies to. */
  relevance: number;
  relevanceBy: 'cosine' | 'coverage' | 'fused';
  clears: boolean;
}

/** `fused` (a floor on the fused score) replaces the two floors. */
export function injectionEvidence(
  hit: { cosine?: number; coverage: number },
  floors: { semantic: number; keyword: number } = INJECTION_FLOORS,
  fused?: number,
): InjectionEvidence {
  if (fused !== undefined) {
    const relevance = fusedScore(hit);
    return { relevance, relevanceBy: 'fused', clears: relevance >= fused };
  }
  return hit.cosine !== undefined
    ? { relevance: hit.cosine, relevanceBy: 'cosine', clears: hit.cosine >= floors.semantic }
    : { relevance: hit.coverage, relevanceBy: 'coverage', clears: hit.coverage >= floors.keyword };
}

/** Gate both result sets by their own floor and merge them, best first. Ties
 *  keep vector hits ahead, then each method's own order. */
export function fuseHits(
  vector: VectorHit[],
  keyword: KeywordMatches | null,
  floors: SearchFloors,
  cap: (content: string) => string,
): SearchHit[] {
  const covered = (id: string): number => keyword?.coverage(id) ?? 0;
  const matches = (id: string): boolean => covered(id) > 0 && covered(id) >= floors.keyword;

  const hits: SearchHit[] = vector
    .filter((v) => v.cosine >= floors.unsupported || covered(v.id) >= WORD_SUPPORT_COVERAGE)
    .map((hit) => ({
      ...hit,
      coverage: covered(hit.id),
      method: matches(hit.id) ? 'hybrid' : 'semantic',
      rankScore: rank(hit.score, covered(hit.id)),
    }));

  const seen = new Set(hits.map((h) => h.id));
  for (const c of keyword?.candidates ?? []) {
    if (seen.has(c.id) || !matches(c.id)) continue;
    seen.add(c.id);
    const score = covered(c.id);
    const engine = keyword?.engine === 'scan' ? 'keyword' : `keyword-${keyword?.engine}`;
    hits.push({
      id: c.id,
      key: c.key,
      content: cap(c.content),
      score,
      namespace: c.namespace,
      provenance: `${engine}:${score.toFixed(2)}`,
      tags: c.tags,
      method: 'keyword',
      coverage: score,
      rankScore: rank(UNSCORED_DENSE, score),
      _lastUsed: c.lastUsed,
    });
  }
  return hits.sort((a, b) => b.rankScore - a.rankScore);
}

/** Put `reordered` hits (a reranker's order) on the rank scores they had as a
 *  set, so the order holds when stores are merged. */
export function keepRankScale(reordered: SearchHit[]): SearchHit[] {
  const scores = reordered.map((h) => h.rankScore).sort((a, b) => b - a);
  return reordered.map((h, i) => ({ ...h, rankScore: scores[i] }));
}

const asWords = (text: string): string =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(' ');

/** The first `limit` of `ranked`. One slot goes to an entry whose key is the
 *  query when ranking left every such entry out. */
export function pageWithExactKey(
  ranked: SearchHit[],
  all: SearchHit[],
  query: string,
  limit: number,
): SearchHit[] {
  const page = ranked.slice(0, limit);
  const wanted = asWords(query);
  if (!wanted || limit < 1 || page.some((h) => asWords(h.key) === wanted)) return page;
  const exact = all.find((h) => asWords(h.key) === wanted);
  return exact ? [...page.slice(0, limit - 1), exact] : page;
}
