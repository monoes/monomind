/**
 * Commit (2): Per-tier fusion weights and floors in memory-bridge-fusion.ts.
 * - `fast` (384d arctic-embed-xs + query prefix): dev-selected DENSE_WEIGHT=0.8,
 *   unscoredDense=0.45, unsupportedDocumentFloor=0.55, injection semantic=0.76,
 *   keyword=0.81, fused=0.70.
 * - `high` (768d gte-modernbert-base): unchanged (0.6, 0.5, 0.55, 0.79/0.81, 0.74).
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  FUSION_PROFILES,
  fusedInjectionFloorFor,
  fusedScore,
  fuseHits,
  fusionProfileFor,
  injectionEvidence,
  injectionFloorsFor,
  searchFloors,
} from '../memory/memory-bridge-fusion.js';

const SAVED_TIER = process.env.MONOMIND_EMBEDDING_TIER;

afterEach(() => {
  if (SAVED_TIER === undefined) delete process.env.MONOMIND_EMBEDDING_TIER;
  else process.env.MONOMIND_EMBEDDING_TIER = SAVED_TIER;
});

describe('per-tier fusion weights and floors', () => {
  it('exposes distinct dev-calibrated fast profile and unchanged high profile', () => {
    expect(FUSION_PROFILES.fast).toEqual({
      denseWeight: 0.8,
      unscoredDense: 0.45,
      unsupportedDocumentFloor: 0.55,
      injectionFloors: { semantic: 0.76, keyword: 0.81 },
      fusedInjectionFloor: 0.7,
    });
    expect(FUSION_PROFILES.high).toEqual({
      denseWeight: 0.6,
      unscoredDense: 0.5,
      unsupportedDocumentFloor: 0.55,
      injectionFloors: { semantic: 0.79, keyword: 0.81 },
      fusedInjectionFloor: 0.74,
    });
  });

  it('resolves the active tier from env when omitted', () => {
    delete process.env.MONOMIND_EMBEDDING_TIER;
    expect(fusionProfileFor().denseWeight).toBe(0.6);
    expect(injectionFloorsFor()).toEqual({ semantic: 0.79, keyword: 0.81 });
    expect(fusedInjectionFloorFor()).toBe(0.74);

    process.env.MONOMIND_EMBEDDING_TIER = 'fast';
    expect(fusionProfileFor().denseWeight).toBe(0.8);
    expect(injectionFloorsFor()).toEqual({ semantic: 0.76, keyword: 0.81 });
    expect(fusedInjectionFloorFor()).toBe(0.7);
  });

  it('computes fusedScore and injectionEvidence using the tier weights and floors', () => {
    // fast: 0.8 * 0.7 + 0.2 * 0.5 = 0.66; keyword-only max: 0.8 * 0.45 + 0.2 * 1 = 0.56 < 0.70
    expect(fusedScore({ cosine: 0.7, coverage: 0.5 }, 'fast')).toBeCloseTo(0.66, 10);
    expect(fusedScore({ coverage: 1 }, 'fast')).toBeCloseTo(0.56, 10);
    expect(fusedScore({ coverage: 1 }, 'fast')).toBeLessThan(fusedInjectionFloorFor('fast'));

    // high (unchanged): 0.6 * 0.7 + 0.4 * 0.5 = 0.62; keyword-only max: 0.6 * 0.5 + 0.4 * 1 = 0.70 < 0.74
    expect(fusedScore({ cosine: 0.7, coverage: 0.5 }, 'high')).toBeCloseTo(0.62, 10);
    expect(fusedScore({ coverage: 1 }, 'high')).toBeCloseTo(0.7, 10);
    expect(fusedScore({ coverage: 1 }, 'high')).toBeLessThan(fusedInjectionFloorFor('high'));

    // semantic floor: 0.77 clears fast (0.76) but not high (0.79)
    expect(
      injectionEvidence({ cosine: 0.77, coverage: 0.1 }, undefined, undefined, 'fast').clears,
    ).toBe(true);
    expect(
      injectionEvidence({ cosine: 0.77, coverage: 0.1 }, undefined, undefined, 'high').clears,
    ).toBe(false);
  });

  it('ranks fuseHits according to tier denseWeight', () => {
    const vector = [
      {
        id: 'dense-strong',
        key: 'dense-strong',
        content: 'a',
        score: 0.75,
        cosine: 0.75,
        namespace: 'knowledge:shared',
        provenance: 'semantic:0.75',
        tags: [],
      },
      {
        id: 'kw-strong',
        key: 'kw-strong',
        content: 'b',
        score: 0.6,
        cosine: 0.6,
        namespace: 'knowledge:shared',
        provenance: 'semantic:0.60',
        tags: [],
      },
    ];
    const keyword = {
      engine: 'scan' as const,
      candidates: [],
      coverage: (id: string) => (id === 'kw-strong' ? 0.9 : 0.4),
    };
    const floors = searchFloors('knowledge:shared', undefined, 'fast');
    // fast (w=0.8): dense-strong = 0.8*0.75 + 0.2*0.4 = 0.68 > kw-strong = 0.8*0.6 + 0.2*0.9 = 0.66
    const fastHits = fuseHits(vector, keyword, floors, (s) => s, 'fast');
    expect(fastHits[0].id).toBe('dense-strong');

    // high (w=0.6): kw-strong = 0.6*0.6 + 0.4*0.9 = 0.72 > dense-strong = 0.6*0.75 + 0.4*0.4 = 0.61
    const highHits = fuseHits(vector, keyword, floors, (s) => s, 'high');
    expect(highHits[0].id).toBe('kw-strong');
  });
});
