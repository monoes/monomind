/**
 * Paired comparison of two retrievers on the same queries (#893): per-query
 * deltas, win/loss counts and a paired randomisation (sign-flip) test.
 */

export interface PairedDeltas {
  meanDelta: number;
  wins: number;
  losses: number;
  ties: number;
  /** Two-sided p of the paired randomisation test on the mean delta. */
  p: number;
}

const EPSILON = 1e-12;
/** Up to this many non-zero deltas every sign assignment is enumerated. */
const EXACT_LIMIT = 16;

/** mulberry32: a small seeded generator, so a report is reproducible. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

/**
 * Probability, under "the two retrievers are exchangeable per query", of a mean
 * delta at least as far from zero as the observed one.
 */
export function randomisationTest(deltas: number[], iterations = 20_000, seed = 893): number {
  const nonZero = deltas.filter((d) => Math.abs(d) > EPSILON);
  if (nonZero.length === 0) return 1;
  const observed = Math.abs(nonZero.reduce((a, b) => a + b, 0)) - EPSILON;
  const extreme = (flip: (i: number) => boolean) =>
    Math.abs(nonZero.reduce((sum, d, i) => sum + (flip(i) ? -d : d), 0)) >= observed;

  let count = 0;
  if (nonZero.length <= EXACT_LIMIT) {
    const total = 2 ** nonZero.length;
    for (let mask = 0; mask < total; mask++) if (extreme((i) => (mask & (1 << i)) !== 0)) count++;
    return count / total;
  }
  const random = seededRandom(seed);
  for (let n = 0; n < iterations; n++) if (extreme(() => random() < 0.5)) count++;
  // The observed assignment counts as one draw, so p is never reported as 0.
  return (count + 1) / (iterations + 1);
}

/** `a - b` per query, both indexed the same way. */
export function pairedDeltas(a: number[], b: number[]): PairedDeltas {
  if (a.length !== b.length) throw new Error(`unpaired scores: ${a.length} vs ${b.length}`);
  const deltas = a.map((x, i) => x - b[i]);
  const wins = deltas.filter((d) => d > EPSILON).length;
  const losses = deltas.filter((d) => d < -EPSILON).length;
  return {
    meanDelta: deltas.length ? deltas.reduce((x, y) => x + y, 0) / deltas.length : 0,
    wins,
    losses,
    ties: deltas.length - wins - losses,
    p: randomisationTest(deltas),
  };
}
