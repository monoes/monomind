/**
 * "No loss elsewhere" for graph citations (#907): the golden-set documents and
 * questions through `knowledge_search` over a populated graph. The graph is the
 * names that share a sentence in each chunk, recorded as if stated, so that it
 * is followed: with no citation (what shipped before), with each fact citing
 * the chunk it came from, and citing an arbitrary chunk (the worst an
 * extractor's citations can be). The embedding model is `golden.ab`'s (gte).
 *
 *   run golden-graph.ab                                  # dev split
 *   MONOMIND_AB_SPLIT=test run golden-graph.ab           # held out
 *   MONOMIND_AB_VARIANTS='[{"name":"x","keepTop":3}]'    # other fusion options
 *   MONOMIND_AB_CITES=own run golden-graph.ab            # one kind of citation
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ingestDocument } from '../../knowledge/document-pipeline.js';
import { dedupeByDoc, scoreQuery } from '../../knowledge/eval/metrics.js';
import { knowledgeTools } from '../../mcp-tools/knowledge-tools.js';
import { SOURCE_FUSION, type SourceFusionOptions } from '../../memory/graph-source-fusion.js';
import { bridgeListEntries, shutdownBridge } from '../../memory/memory-bridge.js';
import { heuristicExtract, kgIngest, kgRollback, kgStats } from '../../memory/memory-kg.js';
import { pairedDeltas } from '../retrieval-gate/stats.js';
import { useMode } from '../retrieval-gate/store.js';
import { selectCorpus } from './corpus.js';
import { percentile, writeResult } from './env.js';
import { openStore } from './store.js';
import { registerQueries } from './swap-embedder.js';

vi.mock('../../utils/transformers-loader.js', async (original) =>
  (await import('./swap-embedder.js')).swapLoader(await original()),
);

/** Facts recorded per chunk: enough to crowd a search, quick enough to write. */
const FACTS_PER_CHUNK = 2;
type Variant = { name: string } & Partial<SourceFusionOptions>;
const VARIANTS: Variant[] = process.env.MONOMIND_AB_VARIANTS
  ? JSON.parse(process.env.MONOMIND_AB_VARIANTS)
  : [{ name: 'shipped' }];
const CITES = (process.env.MONOMIND_AB_CITES ?? 'own,arbitrary').split(',');
const SPLIT = process.env.MONOMIND_AB_SPLIT ?? 'dev';

interface Row {
  id: string;
  rr: number;
  r1: number;
  r5: number;
  /** A relevant document among the first ten results of the page. */
  page10: number;
  tokens: number;
  added: number;
  relationTokens: number;
  ms: number;
}

interface Answer {
  results: Array<{ kind: string; filePath?: string }>;
  graphSources?: { relationTokens: number; addedExcerpts: number };
}

async function chunks(): Promise<Array<{ key: string; content: string }>> {
  const all: Array<{ key: string; content: string }> = [];
  for (let offset = 0; ; offset += 500) {
    const page = await bridgeListEntries({ namespace: 'knowledge:shared', limit: 500, offset });
    all.push(...(page?.entries ?? []));
    if ((page?.entries.length ?? 0) < 500) return all.sort((a, b) => a.key.localeCompare(b.key));
  }
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

it('golden set over a populated graph', async () => {
  const corpus = selectCorpus();
  console.log('corpus', corpus.info);
  const queries = corpus.queries.filter((q) => q.split === SPLIT);
  registerQueries(queries.map((q) => q.query));
  const store = await openStore('golden-graph-907');
  await useMode('semantic');
  const idOf = new Map<string, string>();
  for (const d of corpus.docs) {
    const path = join(store.root, d.id.replace(/(^|\/)\./g, '$1dot-'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, d.text);
    idOf.set(path, d.id);
    const result = await ingestDocument(path, 'shared', store.root);
    expect(result.error, d.id).toBeUndefined();
  }
  const stored = await chunks();
  console.log(`chunks ${stored.length}`);
  const arbitrary = (key: string) =>
    stored[createHash('sha256').update(key).digest().readUInt32BE(0) % stored.length].key;

  const record = async (cite?: (key: string) => string) => {
    for (const chunk of stored) {
      const edges = heuristicExtract(chunk.content)
        .edges.slice(0, FACTS_PER_CHUNK)
        .map((e) => ({ ...e, ...(cite ? { chunkIds: [cite(chunk.key)] } : {}) }));
      if (!edges.length) continue;
      const res = await kgIngest({ nodes: [], edges, originRef: `extract:${chunk.key}` });
      expect(res.success, res.error).toBe(true);
    }
  };

  const tool = knowledgeTools.find((t) => t.name === 'knowledge_search');
  const runs: Record<string, Row[]> = {};
  const run = async (name: string) => {
    for (const [mode, surfaces] of [
      ['routed', undefined],
      ['kg', ['chunks', 'kg']],
    ] as const) {
      const rows: Row[] = [];
      for (const q of queries) {
        const started = performance.now();
        const res = (await tool?.handler({
          query: q.query,
          store: 'project',
          surfaces: surfaces && [...surfaces],
        })) as { content: { text: string }[] };
        const ms = performance.now() - started;
        const answer = JSON.parse(res.content[0].text) as Answer;
        const docs = answer.results.map((r) =>
          r.kind === 'excerpt' ? idOf.get(r.filePath ?? '') : undefined,
        );
        const scored = scoreQuery({
          queryId: q.id,
          query: '',
          relevant: q.relevant,
          ranked: dedupeByDoc(
            docs.flatMap((docId, i) => (docId ? [{ docId, chunkIndex: i, score: -i }] : [])),
            10,
          ),
          latencyMs: ms,
        });
        rows.push({
          id: q.id,
          rr: scored.reciprocalRank,
          r1: scored.recallAt[1],
          r5: scored.recallAt[5],
          page10: Number(docs.slice(0, 10).some((d) => d && q.relevant.includes(d))),
          tokens: Math.ceil(JSON.stringify(answer.results).length / 4),
          added: answer.graphSources?.addedExcerpts ?? 0,
          relationTokens: answer.graphSources?.relationTokens ?? 0,
          ms,
        });
      }
      runs[`${mode}/${name}`] = rows;
    }
  };

  await record();
  console.log('graph', await kgStats());
  await run('no-citations');
  const defaults = { ...SOURCE_FUSION };
  for (const [i, kind] of CITES.entries()) {
    if (i > 0) for (const chunk of stored) await kgRollback({ originRef: `extract:${chunk.key}` });
    await record(kind === 'own' ? (key) => key : arbitrary);
    for (const { name, ...options } of VARIANTS) {
      Object.assign(SOURCE_FUSION, defaults, options);
      await run(`${kind}/${name}`);
    }
  }

  const f = (x: number) => x.toFixed(3);
  console.log(`golden over a populated graph, ${SPLIT}: ${queries.length} questions`);
  console.log(
    '| run | MRR@10 | R@1 | R@5 | in page top-10 | tokens | relation tokens | added | p50 ms | MRR w/l | p | page top-10 w/l | p |',
  );
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [name, rows] of Object.entries(runs)) {
    const base = runs[`${name.split('/')[0]}/no-citations`];
    const col = (list: Row[], key: keyof Row) => list.map((r) => Number(r[key]));
    const rr = pairedDeltas(col(rows, 'rr'), col(base, 'rr'));
    const page = pairedDeltas(col(rows, 'page10'), col(base, 'page10'));
    console.log(
      `| ${name} | ${f(mean(col(rows, 'rr')))} | ${f(mean(col(rows, 'r1')))} | ${f(mean(col(rows, 'r5')))} | ` +
        `${f(mean(col(rows, 'page10')))} | ${mean(col(rows, 'tokens')).toFixed(0)} | ` +
        `${mean(col(rows, 'relationTokens')).toFixed(0)} | ${mean(col(rows, 'added')).toFixed(2)} | ` +
        `${percentile(col(rows, 'ms'), 50).toFixed(0)} | ${rr.wins}/${rr.losses} | ${rr.p.toFixed(4)} | ` +
        `${page.wins}/${page.losses} | ${page.p.toFixed(4)} |`,
    );
  }
  writeResult(`golden-graph-907-${SPLIT}`, { corpus: corpus.info, chunks: stored.length, runs });
  await shutdownBridge();
});
