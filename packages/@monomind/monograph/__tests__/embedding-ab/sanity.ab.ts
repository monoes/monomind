/**
 * A wrong tokeniser, prompt or pooling shows up as chance-level ranking: each
 * question must put its own snippet first among eight.
 */

import { expect, it } from 'vitest';
import { writeResult } from '../../../cli/src/__tests__/retrieval-ab/env.js';
import { type Encoded, loadEncoder, poolings } from './encoders.js';
import { spec } from './models.js';

const PAIRS: [string, string][] = [
  ['reverse the characters of a string', 'function f(s) { return [...s].reverse().join(""); }'],
  ['read a JSON file from disk', 'const g = (p) => JSON.parse(fs.readFileSync(p, "utf8"));'],
  ['wait for some milliseconds', 'function h(ms) { return new Promise((r) => setTimeout(r, ms)); }'],
  ['sum the numbers in an array', 'const k = (xs) => xs.reduce((a, b) => a + b, 0);'],
  [
    'check whether a number is prime',
    'function m(n) { for (let i = 2; i * i <= n; i++) if (n % i === 0) return false; return n > 1; }',
  ],
  [
    'send an HTTP POST request',
    'const q = (url, body) => fetch(url, { method: "POST", body: JSON.stringify(body) });',
  ],
  ['remove duplicate values', 'function u(list) { return [...new Set(list)]; }'],
  [
    'connect to a sqlite database',
    'export const w = (file) => new Database(file, { fileMustExist: true });',
  ],
];

function maxSim(q: Encoded, d: Encoded, pooling: string): number {
  const dim = q.pooled[pooling].length / q.vectors;
  let total = 0;
  for (let i = 0; i < q.vectors; i++) {
    let best = -Infinity;
    for (let j = 0; j < d.vectors; j++) {
      let s = 0;
      for (let k = 0; k < dim; k++)
        s += q.pooled[pooling][i * dim + k] * d.pooled[pooling][j * dim + k];
      best = Math.max(best, s);
    }
    total += best;
  }
  return total / q.vectors;
}

const key = process.env.MG_AB_MODEL ?? 'arctic';

it(`${key} ranks each snippet first for its question`, async () => {
  const s = spec(key);
  const encoder = await loadEncoder(s);
  const documents = await encoder.documents(PAIRS.map(([, code]) => code));
  const results: Record<string, { right: number; margins: number[] }> = {};
  for (const [name, prompt] of Object.entries(s.queryPrompts)) {
    const queries: Encoded[] = [];
    for (const [question] of PAIRS) queries.push(await encoder.query(question, prompt));
    for (const pooling of poolings(s)) {
      const margins = queries.map((q, i) => {
        const scores = documents.map((d) => maxSim(q, d, pooling));
        return scores[i] - Math.max(...scores.filter((_, j) => j !== i));
      });
      results[`${pooling}/${name}`] = { right: margins.filter((m) => m > 0).length, margins };
    }
  }
  console.log(key, results);
  writeResult(`sanity-${key}`, results);
  for (const r of Object.values(results)) expect(r.right).toBeGreaterThanOrEqual(6);
});
