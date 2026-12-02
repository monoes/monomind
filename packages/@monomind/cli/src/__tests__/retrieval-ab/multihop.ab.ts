/**
 * Graph citations on the multi-hop set (#907): `knowledge_search` over the same
 * documents and the same graph, first with no fact citing a chunk (what shipped
 * before), then with citations under each fusion variant.
 *
 *   run multihop.ab                                  # dev split, default variants
 *   MONOMIND_AB_SPLIT=test run multihop.ab           # held out, aggregates only
 *   MONOMIND_AB_VARIANTS='[{"name":"x","boost":1}]'  # other fusion options
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ingestDocument } from '../../knowledge/document-pipeline.js';
import { knowledgeTools } from '../../mcp-tools/knowledge-tools.js';
import { SOURCE_FUSION, type SourceFusionOptions } from '../../memory/graph-source-fusion.js';
import { bridgeListEntries, shutdownBridge } from '../../memory/memory-bridge.js';
import { kgIngest } from '../../memory/memory-kg.js';
import { routeQuery } from '../../memory/query-router.js';
import { pairedDeltas } from '../retrieval-gate/stats.js';
import { useMode } from '../retrieval-gate/store.js';
import { percentile, writeResult } from './env.js';
import { type HopQuestion, multihopWorld } from './multihop-corpus.js';
import { openStore } from './store.js';
import { registerQueries } from './swap-embedder.js';

vi.mock('../../utils/transformers-loader.js', async (original) =>
  (await import('./swap-embedder.js')).swapLoader(await original()),
);

type Variant = { name: string } & Partial<SourceFusionOptions>;
const VARIANTS: Variant[] = process.env.MONOMIND_AB_VARIANTS
  ? JSON.parse(process.env.MONOMIND_AB_VARIANTS)
  : [{ name: 'shipped' }];

interface Row {
  id: string;
  split: string;
  routed: boolean;
  all5: number;
  all10: number;
  recall10: number;
  lastRr: number;
  answered: number;
  tokens: number;
  relationTokens: number;
  added: number;
  ms: number;
}

interface Answer {
  results: Array<{ kind: string; filePath?: string }>;
  graphSources?: { relationTokens: number; addedExcerpts: number };
}

async function ask(query: string, surfaces?: string[]): Promise<Answer> {
  const tool = knowledgeTools.find((t) => t.name === 'knowledge_search');
  const res = (await tool?.handler({ query, store: 'project', surfaces })) as {
    content: { text: string }[];
  };
  return JSON.parse(res.content[0].text) as Answer;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

it('multi-hop questions', async () => {
  const world = multihopWorld();
  registerQueries([...world.questions.map((q) => q.query), ...world.unanswerable]);
  const store = await openStore('multihop-907');
  await useMode('semantic');
  const files = new Map<string, string>();
  for (const d of world.docs) {
    const path = join(store.root, `${d.id}.md`);
    writeFileSync(path, d.text);
    files.set(d.id, path);
    const result = await ingestDocument(path, 'shared', store.root);
    expect(result.error, d.id).toBeUndefined();
    expect(result.chunksIndexed, d.id).toBe(1);
  }
  const listed = await bridgeListEntries({ namespace: 'knowledge:shared', limit: 1000 });
  const keyOf = new Map(
    (listed?.entries ?? []).map((e) => [
      e.tags.find((t: string) => t.startsWith('src:'))?.slice(4),
      e.key,
    ]),
  );
  const record = async (cite: boolean) => {
    for (const d of world.docs) {
      const edges = world.edges
        .filter((e) => e.cites === d.id)
        .map(({ cites, ...edge }) => {
          const key = keyOf.get(files.get(cites)) as string;
          expect(key, cites).toBeDefined();
          return { ...edge, ...(cite ? { chunkIds: [key] } : {}) };
        });
      if (!edges.length) continue;
      const res = await kgIngest({ nodes: [], edges, originRef: `extract:${d.id}` });
      expect(res.success, res.error).toBe(true);
    }
  };

  const docOf = new Map([...files].map(([id, path]) => [path, id]));
  const measure = async (q: HopQuestion, surfaces?: string[]): Promise<Row> => {
    const started = performance.now();
    const answer = await ask(q.query, surfaces);
    const ms = performance.now() - started;
    const ranked = answer.results.map((r) =>
      r.kind === 'excerpt' ? docOf.get(r.filePath ?? '') : undefined,
    );
    const at = q.support.map((id) => ranked.indexOf(id));
    const within = (k: number) => Number(at.every((i) => i >= 0 && i < k));
    const last = at[at.length - 1];
    return {
      id: q.id,
      split: q.split,
      routed: routeQuery(q.query).surfaces.includes('kg'),
      all5: within(5),
      all10: within(10),
      recall10: mean(at.map((i) => Number(i >= 0 && i < 10))),
      lastRr: last >= 0 ? 1 / (last + 1) : 0,
      answered: Number(JSON.stringify(answer.results).includes(q.answer)),
      tokens: Math.ceil(JSON.stringify(answer.results).length / 4),
      relationTokens: answer.graphSources?.relationTokens ?? 0,
      added: answer.graphSources?.addedExcerpts ?? 0,
      ms,
    };
  };

  const split = process.env.MONOMIND_AB_SPLIT ?? 'dev';
  const questions = world.questions.filter((q) => q.split === split);
  const runs: Record<string, { rows: Row[]; unanswerableDocs: number }> = {};
  const run = async (name: string) => {
    for (const [mode, surfaces] of [
      ['routed', undefined],
      ['kg', ['chunks', 'kg']],
    ] as const) {
      const rows: Row[] = [];
      for (const q of questions) rows.push(await measure(q, surfaces && [...surfaces]));
      let unanswerableDocs = 0;
      for (const query of world.unanswerable)
        unanswerableDocs += (await ask(query, surfaces && [...surfaces])).results.filter(
          (r) => r.kind === 'excerpt',
        ).length;
      runs[`${mode}/${name}`] = { rows, unanswerableDocs };
    }
  };

  await record(false);
  await run('no-citations');
  await record(true);
  const defaults = { ...SOURCE_FUSION };
  for (const { name, ...options } of VARIANTS) {
    Object.assign(SOURCE_FUSION, defaults, options);
    await run(name);
  }

  const f = (x: number) => x.toFixed(3);
  console.log(
    `multi-hop ${split}: ${questions.length} questions, ${world.docs.length} documents, ` +
      `${world.edges.length} edges; routed to the graph: ` +
      `${runs['routed/no-citations'].rows.filter((r) => r.routed).length}`,
  );
  console.log(
    '| run | all@5 | all@10 | recall@10 | last-hop MRR | answer shown | tokens | relation tokens | added | unanswerable docs | p50 ms | all@10 w/l | p | all@5 w/l | p |',
  );
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [name, { rows, unanswerableDocs }] of Object.entries(runs)) {
    const base = runs[`${name.split('/')[0]}/no-citations`].rows;
    const col = (key: keyof Row) => rows.map((r) => Number(r[key]));
    const versus = (key: 'all5' | 'all10') =>
      pairedDeltas(
        col(key),
        base.map((r) => r[key]),
      );
    const [d10, d5] = [versus('all10'), versus('all5')];
    console.log(
      `| ${name} | ${f(mean(col('all5')))} | ${f(mean(col('all10')))} | ${f(mean(col('recall10')))} | ` +
        `${f(mean(col('lastRr')))} | ${f(mean(col('answered')))} | ${mean(col('tokens')).toFixed(0)} | ` +
        `${mean(col('relationTokens')).toFixed(0)} | ${mean(col('added')).toFixed(2)} | ` +
        `${unanswerableDocs} | ${percentile(col('ms'), 50).toFixed(0)} | ${d10.wins}/${d10.losses} | ` +
        `${d10.p.toFixed(4)} | ${d5.wins}/${d5.losses} | ${d5.p.toFixed(4)} |`,
    );
  }
  writeResult(`multihop-907-${split}`, { split, questions: questions.length, runs });
  await shutdownBridge();
});
