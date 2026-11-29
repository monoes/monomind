/**
 * The product's score floors and fusion weight are calibrated on the shipped
 * model's cosines. To judge another model through the same pipeline, its
 * cosines are mapped linearly onto that scale: the map is fitted on development
 * queries only, from two anchors (a typical unrelated pair and a typical
 * relevant pair). Being monotone it does not change the dense ranking, and the
 * identity map is the shipped pipeline.
 */

import type * as Fusion from '../../memory/memory-bridge-fusion.js';

export interface Anchors {
  /** Median over queries of the median cosine to every chunk. */
  background: number;
  /** Median over queries of the best cosine to a relevant chunk. */
  relevant: number;
}

export interface Scale {
  a: number;
  b: number;
}

export const IDENTITY: Scale = { a: 0, b: 1 };
const scale: Scale = { ...IDENTITY };
/** The share of a vector hit's score that is its cosine (feedback blending has
 *  the rest; the runs have no automem config, so the default applies). */
const COSINE_SHARE = 0.8;

export const setScale = (next: Scale): void => {
  Object.assign(scale, next);
};

/** Diagnostic: without the higher floor for chunks that share no query word,
 *  to show what that floor costs in recall and buys in abstention. */
export const floorOff = (): boolean => process.env.MONOMIND_AB_NO_FLOOR === '1';

/** The shipped fusion constants the diagnostics and the tuning start from. */
export const SHIPPED_DENSE_WEIGHT = 0.6;
const UNSCORED_DENSE = 0.5;
/** Tuning, on the development split: the vector score's share of the rank score. */
export const denseWeight = (): number =>
  Number(process.env.MONOMIND_AB_DENSE_WEIGHT ?? SHIPPED_DENSE_WEIGHT);

/** Appended to a result's name, so no variation replaces a shipped-setting run. */
export const settingSuffix = (): string =>
  (floorOff() ? '-nofloor' : '') +
  (denseWeight() === SHIPPED_DENSE_WEIGHT ? '' : `-w${denseWeight()}`);

/** The rank score under another dense weight. The query coverage is a keyword
 *  hit's score, and is recovered from a vector hit's shipped rank score. */
function reweigh(hit: Fusion.SearchHit): Fusion.SearchHit {
  const keywordOnly = hit.method === 'keyword';
  const dense = keywordOnly ? UNSCORED_DENSE : hit.score;
  const covered = keywordOnly
    ? hit.score
    : (hit.rankScore - SHIPPED_DENSE_WEIGHT * hit.score) / (1 - SHIPPED_DENSE_WEIGHT);
  const w = denseWeight();
  return { ...hit, rankScore: w * dense + (1 - w) * covered };
}

export function fitScale(candidate: Anchors, reference: Anchors): Scale {
  const b =
    (reference.relevant - reference.background) / (candidate.relevant - candidate.background);
  return { a: reference.background - b * candidate.background, b };
}

const map = (x: number): number => scale.a + scale.b * x;
const unmap = (y: number): number => (y - scale.a) / scale.b;

/** `vi.mock` factory for `memory/memory-bridge-fusion.js`. The store query gets
 *  floors in the candidate's cosines; fusion sees everything on the reference
 *  scale. */
export function swapFusion(actual: typeof Fusion): typeof Fusion {
  return {
    ...actual,
    searchFloors: (namespace, threshold) => {
      const floors = actual.searchFloors(namespace, threshold);
      return {
        ...floors,
        semantic: unmap(floors.semantic),
        unsupported: unmap(floorOff() ? floors.semantic : floors.unsupported),
      };
    },
    fuseHits: (vector, keyword, floors, cap) => {
      const hits = actual.fuseHits(
        vector.map((v) => ({
          ...v,
          cosine: map(v.cosine),
          score: v.score + COSINE_SHARE * (map(v.cosine) - v.cosine),
        })),
        keyword,
        { ...floors, semantic: map(floors.semantic), unsupported: map(floors.unsupported) },
        cap,
      );
      if (denseWeight() === SHIPPED_DENSE_WEIGHT) return hits;
      return hits.map(reweigh).sort((a, b) => b.rankScore - a.rankScore);
    },
  };
}
