/**
 * The #893 gate with a candidate embedding model, on the reference scale its
 * golden run fitted: the question set over the gate's hybrid corpus (with its
 * baselines and the shuffled-headings placebo), the unanswerable questions, and
 * every behaviour case.
 */

import { expect, it, vi } from 'vitest';
import { searchKnowledge } from '../../knowledge/document-pipeline.js';
import { assignSplits } from '../../knowledge/eval/golden-set.js';
import type { QueryOutcome } from '../../knowledge/eval/metrics.js';
import { shutdownBridge } from '../../memory/memory-bridge.js';
import { EXCERPT_CASES } from '../retrieval-gate/cases-excerpts.js';
import { FACT_CASES } from '../retrieval-gate/cases-facts.js';
import { RANKING_CASES } from '../retrieval-gate/cases-ranking.js';
import { VERSION_CASES } from '../retrieval-gate/cases-versions.js';
import {
  DOCUMENTS,
  index,
  pipelineSearch,
  QUESTIONS,
  render,
  runBaselines,
  runPipeline,
  shuffleHeadings,
  UNANSWERABLE,
} from '../retrieval-gate/retrievers.js';
import { load, memoryMb, readResult, writeResult } from './env.js';
import { type Pool, type Row, toRow } from './rows.js';
import { openStore } from './store.js';
import { embedderKey, registerQueries } from './swap-embedder.js';
import { denseWeight, floorOff, type Scale, setScale, settingSuffix } from './swap-fusion.js';

vi.mock('../../utils/transformers-loader.js', async (original) =>
  (await import('./swap-embedder.js')).swapLoader(await original()),
);
vi.mock('../../memory/memory-bridge-search.js', async (original) =>
  (await import('./swap-embedder.js')).swapSearch(await original()),
);
vi.mock('../../memory/memory-bridge-fusion.js', async (original) =>
  (await import('./swap-fusion.js')).swapFusion(await original()),
);

const splits = assignSplits(QUESTIONS);

function rows(outcomes: QueryOutcome[]): Row[] {
  return outcomes.map((o) =>
    toRow(
      { id: o.queryId, split: splits.get(o.queryId) ?? 'dev', relevant: o.relevant },
      o.ranked,
      o.latencyMs,
    ),
  );
}

it(`gate: ${embedderKey()}`, async () => {
  const golden = readResult<{ scale: Scale }>(`golden-${embedderKey()}-current`);
  expect(golden, 'run golden.ab for this embedder first').not.toBeNull();
  setScale((golden as { scale: Scale }).scale);
  const cases = [...RANKING_CASES, ...VERSION_CASES, ...EXCERPT_CASES, ...FACT_CASES];
  // The dense baseline embeds queries without searching.
  registerQueries(QUESTIONS.map((q) => q.query));
  const loadAtStart = load();

  const store = await openStore(`gate-${embedderKey()}`);
  const indexMs = await index(store, DOCUMENTS);
  const retrievers: Record<string, Row[]> = { pipeline: rows(await runPipeline(store)) };
  const unanswerableSplit = assignSplits(
    UNANSWERABLE.map((query) => ({ id: query, query, relevant: [] })),
  );
  const unanswered: Array<{ split: string; abstained: boolean }> = [];
  for (const query of UNANSWERABLE)
    unanswered.push({
      split: unanswerableSplit.get(query) as string,
      abstained: (await pipelineSearch(store, query)).length === 0,
    });

  if (embedderKey() === 'gte' && !settingSuffix()) {
    const pools: Pool[] = [];
    const text = new Map(DOCUMENTS.map((d) => [d.id, render(d)]));
    for (const q of QUESTIONS) {
      const hits = await searchKnowledge(q.query, {
        rootDir: store.root,
        store: 'project',
        limit: 50,
        skipRerank: true,
      });
      pools.push({
        id: q.id,
        split: splits.get(q.id) ?? 'dev',
        query: q.query,
        relevant: q.relevant,
        candidates: hits.map((h) => {
          const docId = (h.filePath.split('/').pop() ?? '').replace(/\.md$/, '');
          return {
            docId,
            chunkIndex: h.chunkIndex,
            score: h.similarity,
            // Every gate document is one chunk; the warm-up file has no entry.
            text: text.get(docId) ?? h.text,
          };
        }),
      });
    }
    writeResult('pools-gate', pools);
  }

  for (const [name, outcomes] of Object.entries(await runBaselines()))
    retrievers[name] = rows(outcomes);
  const shuffled = await openStore(`gate-shuffled-${embedderKey()}`);
  await index(shuffled, shuffleHeadings(DOCUMENTS));
  retrievers['shuffled-headings'] = rows(await runPipeline(shuffled));

  const behaviour: Array<{ id: string; holds: boolean; knownFailure?: number; observed: string }> =
    [];
  for (const c of cases) {
    const caseStore = await openStore(`case-${embedderKey()}`);
    let verdict: { holds: boolean; observed: string };
    try {
      verdict = await c.run(caseStore);
    } catch (e) {
      verdict = { holds: false, observed: `setup failed: ${String(e).slice(0, 300)}` };
    }
    console.log(c.id, verdict.holds ? 'holds' : 'DOES NOT HOLD', verdict.observed.slice(0, 160));
    behaviour.push({ id: c.id, knownFailure: c.knownFailure, ...verdict });
  }
  await shutdownBridge();
  writeResult(`gate-${embedderKey()}${settingSuffix()}`, {
    embedder: embedderKey(),
    floor: floorOff() ? 'off' : 'shipped',
    denseWeight: denseWeight(),
    indexMs,
    unanswered,
    behaviour,
    memory: memoryMb(),
    load: { start: loadAtStart, end: load() },
    retrievers,
  });
});
