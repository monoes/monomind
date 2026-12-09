/** Every case and metric of the corpus gate, evaluated against one build. */

import { evaluateRetrieval } from '../../src/search/eval.js';
import { callCases } from './cases-calls.js';
import { impactCases } from './cases-impact.js';
import { symbolCases } from './cases-symbols.js';
import type { Corpus } from './corpus.js';
import type { GateCase, Metrics } from './gate.js';
import { languageMetrics } from './languages.js';
import { retrievalCases } from './retrieval.js';
import { callSlices, graphCalls, ratio, scoreCalls, scoreTestImports } from './score.js';

export const cases: GateCase<Corpus>[] = [...callCases, ...impactCases, ...symbolCases];

export async function measure(corpus: Corpus): Promise<Metrics> {
  const graph = graphCalls(corpus.db);
  const slices = callSlices(corpus.truth);
  const all = scoreCalls(graph, corpus.truth.calls, slices.production);
  const cross = scoreCalls(graph, corpus.truth.calls, slices.crossPackage);
  const tests = scoreTestImports(corpus.db, corpus.truth);
  const search = await evaluateRetrieval(corpus.db, retrievalCases, { k: 5, embedder: null });
  const found = search.results.filter((r) => r.rank !== null).length;
  return {
    'calls.precision': all.precision,
    'calls.recall': all.recall,
    'calls.crossPackage.precision': cross.precision,
    'calls.crossPackage.recall': cross.recall,
    'testImports.static': tests.static,
    'testImports.dynamic': tests.dynamic,
    'retrieval.recallAt5': ratio(found, search.cases),
    // Reciprocal ranks summed to two decimals, so the baseline stays readable.
    'retrieval.mrr': ratio(Math.round(search.mrr * search.cases * 100) / 100, search.cases),
    ...languageMetrics(corpus.db),
  };
}
