/**
 * The configurations taken to the test split, fixed from the dev tables before
 * any test result existed. A variant is `pooling/prompt/dim/combine/weight`.
 */

import { poolings } from './encoders.js';
import { spec } from './models.js';

export interface Choice {
  label: string;
  variant: string;
}

/** What swapping the model and nothing else would do. */
export function dropIn(model: string): string {
  const s = spec(model);
  return `${poolings(s)[0]}/${Object.keys(s.queryPrompts)[0]}/${s.dim}/S/w2`;
}

export const SHIPPED = 'cls/default/384/S/w2';

/** Variants this close to the best dev objective count as equal to it. */
const MARGIN = 0.005;
const VECTORS: Record<string, number> = { S: 0, 'S+B1': 1, 'S+B': 2, 'S|B': 2 };

/**
 * The dev rule, written down before any candidate was ranked: the best
 * objective; within the margin of it, fewer vectors, then the shipped weight,
 * then the documented pooling and prompt.
 */
export function choose(model: string, objectives: [string, number][]): string {
  const s = spec(model);
  const best = Math.max(...objectives.map(([, x]) => x));
  const preference = (variant: string): number[] => {
    const [pooling, prompt, , combine, weight] = variant.split('/');
    return [
      VECTORS[combine],
      weight === 'w2' ? 0 : 1,
      poolings(s).indexOf(pooling),
      Object.keys(s.queryPrompts).indexOf(prompt),
    ];
  };
  const order = (a: [string, number], b: [string, number]) => {
    const [x, y] = [preference(a[0]), preference(b[0])];
    const differs = x.findIndex((value, i) => value !== y[i]);
    return differs === -1 ? b[1] - a[1] : x[differs] - y[differs];
  };
  return objectives.filter(([, x]) => x >= best - MARGIN).sort(order)[0][0];
}

const chosen = (pooling: string, prompt: string, dim: number, rest: [string, string]) => {
  const at = `${pooling}/${prompt}/${dim}`;
  return [
    { label: rest[0], variant: `${at}/${rest[0]}` },
    { label: rest[1], variant: `${at}/${rest[1]}` },
  ];
};

/**
 * The first choice of a model is what `choose` picked on dev; the second is its
 * best configuration on summaries alone, for a product that would not embed
 * bodies. Recorded 2026-11-30 before any test ranking.
 */
export const CHOICES: Record<string, Choice[]> = {
  arctic: chosen('cls', 'default', 384, ['S+B/w3', 'S/w1']),
  potion: chosen('default', 'default', 256, ['S+B1/w3', 'S/w1']),
  lateon: chosen('default', 'default', 48, ['S+B/w2', 'S/w1']),
  coderank: chosen('cls', 'default', 768, ['S+B1/w2', 'S/w1']),
  // First body chunks only (MG_AB_BODIES=first); the third is its best at 256 values.
  gemma: [
    ...chosen('sentence', 'code', 768, ['S+B1/w2', 'S/w1']),
    { label: '256d S+B1/w3', variant: 'sentence/search/256/S+B1/w3' },
  ],
};
