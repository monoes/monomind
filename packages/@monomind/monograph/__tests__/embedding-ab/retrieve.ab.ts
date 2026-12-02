/**
 * Ranks every query of one split (`MG_AB_SPLIT=dev|test`) with one model
 * (`MG_AB_MODEL`, or `keyword` for no embedder): every pooling, query prompt,
 * vector length and way of combining summary and body vectors, through the
 * shipped `searchGraphFused` and at other semantic weights.
 * `MG_AB_BODIES=none|first|all` says which body vectors exist.
 */

import type Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import {
  load,
  memoryMb,
  readResult,
  timed,
  writeResult,
} from '../../../cli/src/__tests__/retrieval-ab/env.js';
import type { Embedder } from '../../src/embeddings/store.js';
import { evaluateRetrieval } from '../../src/search/eval.js';
import { searchGraphFused } from '../../src/search/fused-search.js';
import { type Encoder, loadEncoder, poolings } from './encoders.js';
import { fuse, rankOf, SHIPPED_SEMANTIC_WEIGHT, semanticLabels } from './fusion.js';
import { COMBINES, type Combine, Lanes, source } from './lanes.js';
import { type ModelSpec, spec } from './models.js';
import type { CorpusName, Query, Split } from './queries.js';
import { openCorpus, unitsOf } from './units.js';
import { storeName, VectorStore } from './vector-store.js';

const holder = vi.hoisted(() => ({ lane: null as null | ((...args: never[]) => unknown) }));
vi.mock('../../src/embeddings/store.js', async (original) => {
  const actual = (await original()) as Record<string, unknown>;
  return { ...actual, semanticSearch: (...args: never[]) => holder.lane!(...args) };
});

const model = process.env.MG_AB_MODEL ?? 'arctic';
const split = (process.env.MG_AB_SPLIT ?? 'dev') as Split;
const bodies = (process.env.MG_AB_BODIES ?? 'all') as 'none' | 'first' | 'all';
const WEIGHTS = [1, 2, 3, 5];
const K = 10;
const combines: Combine[] =
  bodies === 'none' ? ['S'] : bodies === 'first' ? ['S', 'S+B1'] : [...COMBINES];

export interface Ranked {
  id: string;
  group: string;
  /** Rank in the semantic ranking alone, and in the fused result; null past 10. */
  dense: number | null;
  fused: number | null;
  /** Similarity of the nearest node, what `assessRelevance` compares with its threshold. */
  top?: number;
}

export interface Retrieval {
  model: string;
  split: Split;
  bodies: string;
  variants: Record<string, Ranked[]>;
  timing: Record<string, number[]>;
  load: { start: number[]; end: number[] };
  memory: { rss: number; peak: number };
}

const variants: Retrieval['variants'] = {};
const timing: Retrieval['timing'] = {};
const sample = (name: string, ms: number) => {
  timing[name] ??= [];
  timing[name].push(ms);
};
const record = (variant: string, row: Ranked) => {
  variants[variant] ??= [];
  variants[variant].push(row);
};

/** Keyword search alone, as the product runs it with no model on disk. */
async function keyword(db: Database.Database, q: Query): Promise<void> {
  const options = { scope: q.scope, limit: K };
  const t = await timed(() => searchGraphFused(db, q.query, options));
  sample('search', t.wallMs);
  record('keyword', { id: q.id, group: q.group, dense: null, fused: rankOf(t.value, q) });
}

function truncate(v: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return v;
  const out = new Float32Array((v.length / from) * to);
  for (let row = 0; row < v.length / from; row++) {
    const cut = v.subarray(row * from, row * from + to);
    const norm = Math.hypot(...cut) || 1;
    for (let d = 0; d < to; d++) out[row * to + d] = cut[d] / norm;
  }
  return out;
}

function lanesFor(s: ModelSpec, pooling: string, corpus: CorpusName): Lanes {
  const side = (kind: 'summaries' | 'bodies') =>
    source(new VectorStore(storeName(model, pooling, kind), s.dim), unitsOf(kind, corpus));
  return new Lanes(
    side('summaries'),
    bodies === 'none' ? null : side('bodies'),
    s.kind === 'late',
  );
}

async function candidate(
  s: ModelSpec,
  encoder: Encoder,
  corpus: CorpusName,
  queries: Query[],
  db: Database.Database,
): Promise<void> {
  // Matryoshka models are also measured at a third of their length.
  const dims = model === 'gemma' ? [s.dim, 256] : [s.dim];
  const encoded: { q: Query; prompt: string; vectors: Record<string, Float32Array> }[] = [];
  for (const q of queries)
    for (const [prompt, text] of Object.entries(s.queryPrompts)) {
      const t = await timed(() => encoder.query(q.query, text));
      sample('embed', t.wallMs);
      sample('embedCpu', t.cpuMs);
      encoded.push({ q, prompt, vectors: t.value.pooled });
    }
  for (const pooling of poolings(s)) {
    const lanes = lanesFor(s, pooling, corpus);
    for (const dim of dims)
      for (const { q, prompt, vectors } of encoded) {
        const query = truncate(vectors[pooling], s.dim, dim);
        const scores = lanes.score(query, dim);
        sample(`scanSummary/${dim}`, scores.summaryMs);
        if (bodies !== 'none') sample(`scanBody/${dim}`, scores.bodyMs);
        const embedder: Embedder = {
          model,
          dim,
          embedPassages: async () => [],
          embedQuery: async () => query,
        };
        for (const combine of combines) {
          const name = `${pooling}/${prompt}/${dim}/${combine}`;
          holder.lane = ((_db: Database.Database, _q: unknown, limit: number, label?: string[]) =>
            lanes.search(db, scores, combine, limit, label)) as never;
          const options = { scope: q.scope, limit: K };
          const dense = lanes.search(db, scores, combine, K, semanticLabels(q.scope));
          const t = await timed(() => searchGraphFused(db, q.query, { ...options, embedder }));
          sample(`search/${combine}`, t.wallMs);
          const shipped = rankOf(t.value, q);
          // The copied matching rule agrees with the shipped one on gold questions.
          if (!q.nodeId) {
            const report = await evaluateRetrieval(db, [q], { k: K, embedder });
            expect(report.results[0].rank, `${name} ${q.id}`).toBe(shipped);
          }
          const pool = lanes.search(db, scores, combine, 50, semanticLabels(q.scope));
          for (const weight of WEIGHTS) {
            const copied = rankOf(fuse(db, q.query, options, pool, weight), q);
            // The copied fusion agrees with the shipped one at the shipped weight.
            if (weight === SHIPPED_SEMANTIC_WEIGHT)
              expect(copied, `${name} ${q.id}`).toBe(shipped);
            record(`${name}/w${weight}`, {
              id: q.id,
              group: q.group,
              dense: rankOf(dense, q),
              fused: copied,
              top: dense[0]?.similarity,
            });
          }
        }
      }
    console.log(`${model} ${corpus} ${pooling}: ${queries.length} queries ranked`);
  }
}

it(`ranks the ${split} queries with ${model}`, async () => {
  const all = readResult<Query[]>('queries')!.filter((q) => q.split === split);
  const loadStart = load();
  const s = model === 'keyword' ? null : spec(model);
  const encoder = s ? await loadEncoder(s) : null;
  for (const corpus of new Set(all.map((q) => q.corpus))) {
    const queries = all.filter((q) => q.corpus === corpus);
    const db = openCorpus(corpus);
    if (s) await candidate(s, encoder!, corpus, queries, db);
    else for (const q of queries) await keyword(db, q);
    db.close();
  }
  const result: Retrieval = {
    model,
    split,
    bodies: s ? bodies : 'none',
    variants,
    timing,
    load: { start: loadStart, end: load() },
    memory: memoryMb(),
  };
  writeResult(`retrieve-${model}-${split}${s && bodies !== 'all' ? `-${bodies}` : ''}`, result);
});
