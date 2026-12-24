/**
 * The opt-in fused-score gate on the prompt hook's injection (#900): with
 * `fusedGate` on, a hit is put in a prompt only when its fused score
 * (0.6 x cosine + 0.4 x query coverage) clears one calibrated floor, in place
 * of the cosine and coverage floors. Off by default.
 */

import { describe, expect, it } from 'vitest';
import {
  FUSED_INJECTION_FLOOR,
  fusedScore,
  INJECTION_FLOORS,
  injectionEvidence,
} from '../memory/memory-bridge-fusion.js';

describe('injectionEvidence with a fused floor', () => {
  it('judges 0.6 x cosine + 0.4 x coverage on high tier, whatever found the hit', () => {
    // 0.6 x 0.6 + 0.4 x 1 = 0.76; its cosine alone is under the 0.79 floor.
    const hit = { cosine: 0.6, coverage: 1 };
    const evidence = injectionEvidence(hit, INJECTION_FLOORS, 0.74, 'high');
    expect(evidence.relevanceBy).toBe('fused');
    expect(evidence.relevance).toBeCloseTo(0.76, 10);
    expect(evidence.clears).toBe(true);
    expect(injectionEvidence(hit, INJECTION_FLOORS, undefined, 'high').clears).toBe(false);
    expect(
      injectionEvidence({ cosine: 0.6, coverage: 0.8 }, INJECTION_FLOORS, 0.74, 'high').clears,
    ).toBe(false);
  });

  it('does not let a high cosine alone clear, nor full coverage alone', () => {
    expect(
      injectionEvidence({ cosine: 0.9, coverage: 0 }, INJECTION_FLOORS, 0.74, 'high').clears,
    ).toBe(false);
    expect(injectionEvidence({ coverage: 1 }, INJECTION_FLOORS, 0.74, 'high').clears).toBe(false);
  });

  it('takes the unblended cosine, and an assumed one for a hit the vectors did not return', () => {
    expect(fusedScore({ cosine: 0.7, coverage: 0.5 }, 'high')).toBeCloseTo(0.62, 10);
    expect(fusedScore({ coverage: 0.5 }, 'high')).toBeCloseTo(0.5, 10);
  });

  it('keeps the cosine and coverage floors when no fused floor is given', () => {
    expect(
      injectionEvidence({ cosine: 0.8, coverage: 0.1 }, undefined, undefined, 'high'),
    ).toMatchObject({
      relevanceBy: 'cosine',
      clears: true,
    });
  });

  it('has a calibrated default no keyword-only hit can reach', () => {
    expect(FUSED_INJECTION_FLOOR).toBe(0.74);
    expect(fusedScore({ coverage: 1 }, 'high')).toBeLessThan(FUSED_INJECTION_FLOOR);
  });
});
