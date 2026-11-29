/**
 * One reranker over the candidate lists the shipped first stage produced
 * (golden-set subset and gate questions). Two passage texts: `capped`, the
 * first 500 characters the product hands its reranker, and `full`, the whole
 * chunk. Scores are kept, so pool sizes are compared afterwards.
 */

import { expect, it } from 'vitest';
import { capResultContent } from '../../memory/memory-bridge-core.js';
import { loadTransformers } from '../../utils/transformers-loader.js';
import { load, memoryMb, modelsDir, readResult, timed, writeResult } from './env.js';
import { pick, RERANKERS } from './models.js';
import type { Pool } from './rows.js';
import { loadScorer } from './scorer.js';

const key = process.env.MONOMIND_AB_RERANKER ?? 'ettin-fp32';
/** Candidates scored per query. Whole chunks cost far more, so they stop at the
 *  pool the product reranks today. */
const DEPTH = {
  capped: Number(process.env.MONOMIND_AB_DEPTH_CAPPED ?? 50),
  full: Number(process.env.MONOMIND_AB_DEPTH_FULL ?? 20),
};
const TEXT = {
  capped: (text: string) => capResultContent(text),
  full: (text: string) => text,
};

export interface Scored {
  id: string;
  scores: number[];
  ms: number[];
}

it(`rerank: ${key}`, async () => {
  const spec = pick(RERANKERS, key);
  const corpora = {
    gate: readResult<Pool[]>('pools-gate'),
    golden: readResult<Pool[]>('pools-golden'),
  };
  expect(corpora.golden && corpora.gate, 'run golden.ab and gate.ab for gte first').toBeTruthy();
  const hf = await loadTransformers({ install: false });
  hf.env.cacheDir = modelsDir();
  hf.env.allowRemoteModels = false;
  const rssBefore = memoryMb().rss;
  const loading = await timed(() => loadScorer(hf, spec));
  const score = loading.value;
  const loadAtStart = load();
  const total = { pairs: 0, wallMs: 0, cpuMs: 0 };
  const results: Record<string, Record<string, Scored[]>> = {};
  const modes = (process.env.MONOMIND_AB_TEXTS ?? 'capped,full').split(',') as Array<
    keyof typeof TEXT
  >;

  for (const mode of modes)
    for (const [corpus, pools] of Object.entries(corpora)) {
      const out: Scored[] = [];
      for (const [n, pool] of (pools as Pool[]).entries()) {
        const row: Scored = { id: pool.id, scores: [], ms: [] };
        for (const c of pool.candidates.slice(0, DEPTH[mode])) {
          const t = await timed(() => score(pool.query, TEXT[mode](c.text)));
          row.scores.push(t.value);
          row.ms.push(t.wallMs);
          total.pairs++;
          total.wallMs += t.wallMs;
          total.cpuMs += t.cpuMs;
        }
        out.push(row);
        if (n % 25 === 0) console.log(key, mode, corpus, n, 'load', load().join(' '));
      }
      results[mode] ??= {};
      results[mode][corpus] = out;
      // Kept as it goes: a long run that stops still leaves its finished parts.
      writeResult(`rerank-${key}`, {
        reranker: key,
        spec,
        loadMs: loading.wallMs,
        rssBeforeLoadMb: rssBefore,
        memory: memoryMb(),
        load: { start: loadAtStart, end: load() },
        total,
        depth: DEPTH,
        results,
      });
    }
});
