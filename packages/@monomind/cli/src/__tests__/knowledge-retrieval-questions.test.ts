/**
 * Knowledge retrieval quality gate, question set (#893): the shipped search
 * against each single retriever and two placebos over a hybrid corpus (some
 * documents without vectors), with paired per-query deltas, a randomisation
 * test, abstention, injected tokens, latency and index time.
 *
 * Questions are split dev/test by a hash of their id. Tune weights on dev only;
 * test reports aggregates, never which of its questions failed.
 *
 * Environment switches: see knowledge-retrieval-gate.test.ts.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assignSplits } from '../knowledge/eval/golden-set.js';
import { aggregate } from '../knowledge/eval/metrics.js';
import { publish, writeReport } from './retrieval-gate/gate.js';
import {
  DOCUMENTS,
  index,
  type Outcome,
  pipelineSearch,
  QUESTIONS,
  runBaselines,
  runPipeline,
  shuffleHeadings,
  UNANSWERABLE,
} from './retrieval-gate/retrievers.js';
import { pairedDeltas, randomisationTest } from './retrieval-gate/stats.js';
import { REAL_MODEL, withStore } from './retrieval-gate/store.js';

vi.mock('../utils/transformers-loader.js', async (original) => {
  const actual = await original<typeof import('../utils/transformers-loader.js')>();
  if (process.env.MONOMIND_RETRIEVAL_GATE_MODEL === 'real') return actual;
  const { fakeTransformers } = await import('./retrieval-gate/fake-embedder.js');
  return { ...actual, loadTransformers: async () => fakeTransformers() };
});

/**
 * What the shipped search must keep reaching on each split, a little under what
 * it measured when the floor was set. Raise a floor when a change earns it.
 */
const FLOORS = REAL_MODEL
  ? { dev: { mrr: 0.85, recall5: 0.85 }, test: { mrr: 0.85, recall5: 0.8 } }
  : // The stand-in embedder is weak, and the default model's fusion trusts vectors more (0.8):
    // it measures 0.8125 here, while the real model rose from 0.867 to 0.900.
    { dev: { mrr: 0.8, recall5: 0.85 }, test: { mrr: 0.9, recall5: 0.9 } };

type Name = 'pipeline' | 'dense' | 'bm25' | 'random' | 'shuffled-headings';

const SPLITS = assignSplits(QUESTIONS);
const inSplit = (outcomes: Outcome[], split: 'dev' | 'test') =>
  outcomes.filter((o) => SPLITS.get(o.queryId) === split);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const reciprocal = (outcomes: Outcome[]) => outcomes.map((o) => o.reciprocalRank);

const results = {} as Record<Name, Outcome[]>;
let indexMs = 0;
let answeredUnanswerable = 0;

beforeAll(async () => {
  await withStore(async (store) => {
    indexMs = await index(store, DOCUMENTS);
    results.pipeline = await runPipeline(store);
    for (const query of UNANSWERABLE)
      if ((await pipelineSearch(store, query)).length) answeredUnanswerable++;
    Object.assign(results, await runBaselines());
  });
  await withStore(async (store) => {
    await index(store, shuffleHeadings(DOCUMENTS));
    results['shuffled-headings'] = await runPipeline(store);
  });
}, 600_000);

/** The single retriever with the higher mean reciprocal rank. */
const bestSingle = (): 'dense' | 'bm25' =>
  mean(reciprocal(results.dense)) >= mean(reciprocal(results.bm25)) ? 'dense' : 'bm25';

afterAll(() => {
  if (!results['shuffled-headings']) return;
  const names = Object.keys(results) as Name[];
  const table = names.map((name) => {
    const all = aggregate(results[name]);
    const dev = aggregate(inSplit(results[name], 'dev'));
    const test = aggregate(inSplit(results[name], 'test'));
    return {
      name,
      mrr: all.mrrAt10,
      recall1: all.recallAt1,
      recall5: all.recallAt5,
      devMrr: dev.mrrAt10,
      devRecall5: dev.recallAt5,
      testMrr: test.mrrAt10,
      testRecall5: test.recallAt5,
      answerInExcerpt: mean(results[name].map((o) => Number(o.answerInExcerpt))),
      excerptTokens: mean(results[name].map((o) => o.excerptTokens)),
      p50Ms: all.latencyMsP50,
      p95Ms: all.latencyMsP95,
    };
  });
  const paired = names
    .filter((name) => name !== 'pipeline')
    .map((name) => ({
      against: name,
      ...pairedDeltas(reciprocal(results.pipeline), reciprocal(results[name])),
    }));
  const best = bestSingle();
  const deltas = pairedDeltas(reciprocal(results.pipeline), reciprocal(results[best]));
  const worseThanBest = deltas.losses / QUESTIONS.length;
  const abstained = 1 - answeredUnanswerable / UNANSWERABLE.length;
  const dev = inSplit(results.pipeline, 'dev');
  const devBest = new Map(results[best].map((o) => [o.queryId, o.reciprocalRank]));
  const perQuery = dev.map((o) => ({
    id: o.queryId,
    pipeline: o.reciprocalRank,
    [best]: devBest.get(o.queryId) ?? 0,
    delta: o.reciprocalRank - (devBest.get(o.queryId) ?? 0),
  }));
  const f = (x: number) => x.toFixed(3);

  publish(`Retrieval gate questions (${REAL_MODEL ? 'real model' : 'fake embedder'})`, [
    `${QUESTIONS.length} questions (${dev.length} dev, ${QUESTIONS.length - dev.length} test), ` +
      `${DOCUMENTS.length} documents, indexed in ${indexMs.toFixed(0)} ms.`,
    '',
    '| retriever | MRR@10 | R@1 | R@5 | dev MRR | test MRR | answer in top-5 text | tokens | p50 ms | p95 ms |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...table.map(
      (r) =>
        `| ${r.name} | ${f(r.mrr)} | ${f(r.recall1)} | ${f(r.recall5)} | ${f(r.devMrr)} | ` +
        `${f(r.testMrr)} | ${f(r.answerInExcerpt)} | ${r.excerptTokens.toFixed(0)} | ` +
        `${r.p50Ms.toFixed(1)} | ${r.p95Ms.toFixed(1)} |`,
    ),
    '',
    '| pipeline against | mean RR delta | wins | losses | ties | p (randomisation) |',
    '|---|---|---|---|---|---|',
    ...paired.map(
      (r) =>
        `| ${r.against} | ${f(r.meanDelta)} | ${r.wins} | ${r.losses} | ${r.ties} | ${r.p.toFixed(4)} |`,
    ),
    '',
    `Queries worse than the best single retriever (${best}): ${(worseThanBest * 100).toFixed(1)}%.`,
    `Unanswerable questions answered with nothing: ${(abstained * 100).toFixed(0)}%.`,
    `Dev queries the pipeline loses to ${best}: ${
      perQuery
        .filter((q) => q.delta < 0)
        .map((q) => `${q.id} (${f(q.delta)})`)
        .join(', ') || 'none'
    }.`,
  ]);
  writeReport('questions', {
    realModel: REAL_MODEL,
    indexMs,
    table,
    paired,
    bestSingle: best,
    worseThanBest,
    abstained,
    devPerQuery: perQuery,
  });
});

describe('knowledge retrieval gate, question set', () => {
  it('scores about thirty questions with a held-out split that is not empty', () => {
    expect(QUESTIONS.length).toBeGreaterThanOrEqual(30);
    const ids = new Set(DOCUMENTS.map((d) => d.id));
    for (const q of QUESTIONS) {
      for (const id of q.relevant) expect(ids).toContain(id);
      const source = DOCUMENTS.find((d) => d.id === q.relevant[0]);
      expect(source?.body, `${q.id}: answer`).toContain(q.answer);
    }
    const test = QUESTIONS.filter((q) => SPLITS.get(q.id) === 'test').length;
    expect(test).toBeGreaterThanOrEqual(5);
    expect(QUESTIONS.length - test).toBeGreaterThanOrEqual(15);
  });

  for (const split of ['dev', 'test'] as const)
    it(`keeps the shipped search above its floor on the ${split} split`, () => {
      const score = aggregate(inSplit(results.pipeline, split));
      expect(score.mrrAt10).toBeGreaterThanOrEqual(FLOORS[split].mrr);
      expect(score.recallAt5).toBeGreaterThanOrEqual(FLOORS[split].recall5);
    });

  it('answers none of the unanswerable questions', () => {
    expect(answeredUnanswerable).toBe(0);
  });

  it('tells the shipped search apart from random retrieval', () => {
    const d = pairedDeltas(reciprocal(results.pipeline), reciprocal(results.random));
    expect(d.meanDelta).toBeGreaterThan(0.4);
    expect(d.p).toBeLessThan(0.001);
  });
});

describe('paired randomisation test', () => {
  it('finds nothing in identical scores', () => {
    expect(pairedDeltas([1, 0.5, 0], [1, 0.5, 0])).toEqual({
      meanDelta: 0,
      wins: 0,
      losses: 0,
      ties: 3,
      p: 1,
    });
  });

  it('is exact for few queries: ten wins in ten give 2 / 2^10', () => {
    expect(randomisationTest(Array.from({ length: 10 }, () => 0.5))).toBeCloseTo(2 / 1024, 12);
  });

  it('does not call one win and one loss a difference', () => {
    expect(randomisationTest([0.5, -0.5])).toBe(1);
  });

  it('samples reproducibly for many queries and never reports zero', () => {
    const deltas = Array.from({ length: 40 }, () => 1);
    expect(randomisationTest(deltas)).toBe(randomisationTest(deltas));
    expect(randomisationTest(deltas)).toBeGreaterThan(0);
    expect(randomisationTest(deltas)).toBeLessThan(0.001);
  });

  it('refuses unpaired scores', () => {
    expect(() => pairedDeltas([1], [1, 0])).toThrow('unpaired');
  });
});
