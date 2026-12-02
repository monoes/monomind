/** What both report modules need. */

import { readResult } from '../../../cli/src/__tests__/retrieval-ab/env.js';
import type { Retrieval } from './retrieve.ab.js';

export const MODELS_RUN = ['arctic', 'potion', 'lateon', 'coderank', 'gemma'];
export const f = (x: number, digits = 3): string => x.toFixed(digits);
export const table = (head: string[], rows: string[][]): string[] =>
  [head, head.map(() => '---'), ...rows].map((r) => `| ${r.join(' | ')} |`).concat('');

/** The run with the most body vectors that exists for a model. */
export function retrieval(model: string, split: string): Retrieval | null {
  for (const suffix of ['', '-first', '-none']) {
    const found = readResult<Retrieval>(`retrieve-${model}-${split}${suffix}`);
    if (found) return found;
  }
  return null;
}
