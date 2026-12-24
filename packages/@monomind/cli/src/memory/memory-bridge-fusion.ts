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

import {
  DEFAULT_SEARCH_THRESHOLD,
  type EmbeddingTier,
  resolveEmbeddingTier,
} from './memory-bridge-core.js';
import type { KeywordMatches } from './memory-bridge-keyword.js';

export interface FusionProfile {
  /** Weight of the vector score in the rank score; keyword coverage has the rest. */
  denseWeight: number;
  /** Vector score assumed for a hit the vector path did not return. */
  unscoredDense: number;
  /** Cosine at which a document chunk counts as relevant without word support. */
  unsupportedDocumentFloor: number;
  /** Per-prompt injection floors (#900) for cosine vs keyword-only hits. */
  injectionFloors: { semantic: number; keyword: number };
  /** Opt-in fused-score prompt injection floor (#900). */
  fusedInjectionFloor: number;
}

/**
 * Per-tier fusion weights and floors, each calibrated on dev splits only:
 * - `fast` (`Snowflake/snowflake-arctic-embed-xs` 384d + query prefix):
 *   denseWeight 0.8 selected on the 300-doc golden dev split (n=188);
 *   floors calibrated on #893/#900 dev negatives (n=23: max off-topic 0.499,
 *   max near-miss cosine 0.752 -> 0.76, max fused@0.8 0.696 -> 0.70).
 * - `high` (`Alibaba-NLP/gte-modernbert-base` 768d), the default: unchanged (#895, #900).
 */
export const FUSION_PROFILES: Record<EmbeddingTier, FusionProfile> = {
  fast: {
    denseWeight: 0.8,
    unscoredDense: 0.45,
    unsupportedDocumentFloor: 0.55,
    injectionFloors: { semantic: 0.76, keyword: 0.81 },
    fusedInjectionFloor: 0.7,
  },
  high: {
    denseWeight: 0.6,
    unscoredDense: 0.5,
    unsupportedDocumentFloor: 0.55,
    injectionFloors: { semantic: 0.79, keyword: 0.81 },
    fusedInjectionFloor: 0.74,
  },
};

export function fusionProfileFor(tier: EmbeddingTier = resolveEmbeddingTier()): FusionProfile {
  return FUSION_PROFILES[tier];
}

export function injectionFloorsFor(tier: EmbeddingTier = resolveEmbeddingTier()): {
  semantic: number;
  keyword: number;
} {
  return FUSION_PROFILES[tier].injectionFloors;
}

export function fusedInjectionFloorFor(tier: EmbeddingTier = resolveEmbeddingTier()): number {
  return FUSION_PROFILES[tier].fusedInjectionFloor;
}

/** Query coverage that supports a document chunk under the unsupported floor. */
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
export function searchFloors(
  namespace?: string,
  threshold?: number,
  tier: EmbeddingTier = resolveEmbeddingTier(),
): SearchFloors {
  if (threshold !== undefined)
    return { semantic: threshold, keyword: threshold, unsupported: threshold };
  const profile = fusionProfileFor(tier);
  return {
    semantic: DEFAULT_SEARCH_THRESHOLD,
    keyword: DEFAULT_SEARCH_THRESHOLD,
    unsupported: namespace?.startsWith('knowledge:')
      ? profile.unsupportedDocumentFloor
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

const rank = (dense: number, covered: number, profile: FusionProfile): number =>
  profile.denseWeight * dense + (1 - profile.denseWeight) * covered;

/**
 * Default-tier injection floors (`gte-modernbert-base`). Callers choosing
 * per active tier should use {@link injectionFloorsFor}.
 */
export const INJECTION_FLOORS = FUSION_PROFILES.high.injectionFloors;

/**
 * The fused score of a hit as the rank formula gives it, with the unblended
 * cosine (usage feedback cannot raise it, as with the floors above) and the
 * query coverage; a hit the vector path did not return has the assumed vector
 * score for the tier.
 */
export function fusedScore(
  hit: { cosine?: number; coverage: number },
  tier: EmbeddingTier = resolveEmbeddingTier(),
): number {
  const profile = fusionProfileFor(tier);
  return rank(hit.cosine ?? profile.unscoredDense, hit.coverage, profile);
}

/**
 * Default-tier fused-score injection floor (`gte-modernbert-base`). Callers
 * choosing per active tier should use {@link fusedInjectionFloorFor}.
 */
export const FUSED_INJECTION_FLOOR = FUSION_PROFILES.high.fusedInjectionFloor;

export interface InjectionEvidence {
  /** The value the floor applies to. */
  relevance: number;
  relevanceBy: 'cosine' | 'coverage' | 'fused';
  clears: boolean;
}

/** `fused` (a floor on the fused score) replaces the two floors. */
export function injectionEvidence(
  hit: { cosine?: number; coverage: number },
  floors?: { semantic: number; keyword: number },
  fused?: number,
  tier: EmbeddingTier = resolveEmbeddingTier(),
): InjectionEvidence {
  const effectiveFloors = floors ?? injectionFloorsFor(tier);
  if (fused !== undefined) {
    const relevance = fusedScore(hit, tier);
    return { relevance, relevanceBy: 'fused', clears: relevance >= fused };
  }
  return hit.cosine !== undefined
    ? {
        relevance: hit.cosine,
        relevanceBy: 'cosine',
        clears: hit.cosine >= effectiveFloors.semantic,
      }
    : {
        relevance: hit.coverage,
        relevanceBy: 'coverage',
        clears: hit.coverage >= effectiveFloors.keyword,
      };
}

/** Gate both result sets by their own floor and merge them, best first. Ties
 *  keep vector hits ahead, then each method's own order. */
export function fuseHits(
  vector: VectorHit[],
  keyword: KeywordMatches | null,
  floors: SearchFloors,
  cap: (content: string) => string,
  tier: EmbeddingTier = resolveEmbeddingTier(),
): SearchHit[] {
  const profile = fusionProfileFor(tier);
  const covered = (id: string): number => keyword?.coverage(id) ?? 0;
  const matches = (id: string): boolean => covered(id) > 0 && covered(id) >= floors.keyword;

  const hits: SearchHit[] = vector
    .filter((v) => v.cosine >= floors.unsupported || covered(v.id) >= WORD_SUPPORT_COVERAGE)
    .map((hit) => ({
      ...hit,
      coverage: covered(hit.id),
      method: matches(hit.id) ? 'hybrid' : 'semantic',
      rankScore: rank(hit.score, covered(hit.id), profile),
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
      rankScore: rank(profile.unscoredDense, score, profile),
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
