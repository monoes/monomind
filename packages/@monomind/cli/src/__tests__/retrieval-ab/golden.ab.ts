/**
 * One embedding model and one chunk variant over the golden-set subset: the
 * model's dense ranking, the shipped pipeline (fusion and floors on the
 * reference scale, and unscaled as a drop-in swap would see them), and what
 * indexing and querying cost. The shipped configuration must run first: it
 * fixes the reference scale and the reranker's candidate lists. Runs with
 * another floor or dense weight are saved apart (see swap-fusion.ts).
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { expect, it, vi } from 'vitest';
import { chunkDocument, enrichChunks } from '../../knowledge/document-chunking.js';
import { ingestDocument, searchKnowledge } from '../../knowledge/document-pipeline.js';
import { Bm25Retriever, type EvalChunk } from '../../knowledge/eval/retrievers.js';
import { bridgeGenerateEmbedding, shutdownBridge } from '../../memory/memory-bridge.js';
import { useMode } from '../retrieval-gate/store.js';
import { type AbCorpus, selectCorpus } from './corpus.js';
import { load, memoryMb, percentile, readResult, timed, treeBytes, writeResult } from './env.js';
import { EMBEDDERS, pick } from './models.js';
import { type Chunk, type Pool, type Row, toRow } from './rows.js';
import { openStore } from './store.js';
import { donateSummaries, variant } from './swap-chunking.js';
import { embedderKey, embedStats, registerQueries } from './swap-embedder.js';
import {
  type Anchors,
  denseWeight,
  fitScale,
  floorOff,
  IDENTITY,
  setScale,
  settingSuffix,
} from './swap-fusion.js';

vi.mock('../../utils/transformers-loader.js', async (original) =>
  (await import('./swap-embedder.js')).swapLoader(await original()),
);
vi.mock('../../memory/memory-bridge-search.js', async (original) =>
  (await import('./swap-embedder.js')).swapSearch(await original()),
);
vi.mock('../../memory/memory-bridge-fusion.js', async (original) =>
  (await import('./swap-fusion.js')).swapFusion(await original()),
);
vi.mock('../../knowledge/document-chunking.js', async (original) =>
  (await import('./swap-chunking.js')).swapChunking(await original()),
);

const REFERENCE = 'golden-gte-current';

async function embed(text: string): Promise<number[]> {
  const result = await bridgeGenerateEmbedding(text);
  if (!result) throw new Error('no embedding model');
  return result.embedding;
}

const median = (xs: number[]) => percentile(xs, 50);

/** Exact cosine ranking over every chunk, and the scale anchors from dev. */
async function dense(
  corpus: AbCorpus,
  chunks: EvalChunk[],
): Promise<{ rows: Row[]; anchors: Anchors }> {
  const vectors: number[][] = [];
  for (const c of chunks) vectors.push(await embed(c.text));
  const rows: Row[] = [];
  const background: number[] = [];
  const relevant: number[] = [];
  for (const q of corpus.queries) {
    const started = performance.now();
    const v = await embed(q.query);
    const scored = chunks.map((c, i) => ({
      docId: c.docId,
      chunkIndex: c.chunkIndex,
      score: vectors[i].reduce((sum, x, j) => sum + x * v[j], 0),
    }));
    scored.sort((a, b) => b.score - a.score);
    rows.push(toRow(q, scored.slice(0, 10), performance.now() - started));
    if (q.split !== 'dev') continue;
    background.push(median(scored.map((s) => s.score)));
    relevant.push(scored.find((s) => q.relevant.includes(s.docId))?.score ?? 0);
  }
  return { rows, anchors: { background: median(background), relevant: median(relevant) } };
}

it(`golden: ${embedderKey()} / ${variant()}`, async () => {
  const spec = pick(EMBEDDERS, embedderKey());
  const isReference = embedderKey() === 'gte' && variant() === 'current' && !settingSuffix();
  const reference = readResult<{ anchors: Anchors }>(REFERENCE);
  if (!isReference) expect(reference, `run ${REFERENCE} first`).not.toBeNull();
  const corpus = selectCorpus();
  console.log('corpus', corpus.info);
  registerQueries(corpus.queries.map((q) => q.query));
  const loadAtStart = load();

  const store = await openStore(`golden-${embedderKey()}-${variant()}`);
  const files = corpus.docs.map((d) => ({
    ...d,
    path: join(store.root, d.id.replace(/(^|\/)\./g, '$1dot-')),
  }));
  for (const f of files) {
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.text);
  }
  donateSummaries(files);
  await useMode('semantic');

  let stored = 0;
  const ingest = await timed(async () => {
    for (const [i, f] of files.entries()) {
      const result = await ingestDocument(f.path, 'shared', store.root);
      expect(result.error, f.id).toBeUndefined();
      stored += result.chunksIndexed;
      if (i % 25 === 0) console.log(`ingested ${i + 1}/${files.length}, load ${load()}`);
    }
  });

  const idOf = new Map(files.map((f) => [f.path, f.id]));
  const chunks: EvalChunk[] = [];
  for (const f of files)
    for (const c of enrichChunks(await chunkDocument(`shared:${f.path}`, f.text), f.text, f.path))
      chunks.push({ docId: f.id, chunkIndex: c.chunkIndex, text: c.text });
  expect(chunks.length).toBe(stored);
  const missesBefore = embedStats.documents.texts;
  const denseRun = await dense(corpus, chunks);
  // The vectors compared are the ones that were stored.
  expect(embedStats.documents.texts).toBe(missesBefore);

  const search = async (query: string, limit: number): Promise<Chunk[]> =>
    (
      await searchKnowledge(query, {
        rootDir: store.root,
        store: 'project',
        limit,
        skipRerank: true,
      })
    ).map((h) => {
      const docId = idOf.get(h.filePath) ?? idOf.get(join(store.root, h.filePath));
      if (!docId) throw new Error(`unknown hit ${relative(store.root, h.filePath)}`);
      return { docId, chunkIndex: h.chunkIndex, score: h.similarity };
    });

  const pipeline = async (): Promise<Row[]> => {
    const rows: Row[] = [];
    for (const q of corpus.queries) {
      const t = await timed(() => search(q.query, 10));
      rows.push(toRow(q, t.value, t.wallMs));
    }
    return rows;
  };

  const scale =
    embedderKey() === 'gte'
      ? IDENTITY
      : fitScale(denseRun.anchors, (reference as { anchors: Anchors }).anchors);
  const retrievers: Record<string, Row[]> = { dense: denseRun.rows };
  if (embedderKey() !== 'gte') {
    setScale(IDENTITY);
    retrievers['pipeline-unscaled'] = await pipeline();
  }
  setScale(scale);
  const embedMsBefore = embedStats.queries.wallMs.length;
  retrievers.pipeline = await pipeline();
  const pipelineQueryEmbedMs = embedStats.queries.wallMs.slice(embedMsBefore);

  if (isReference) {
    const keyword = new Bm25Retriever(chunks);
    retrievers.bm25 = [];
    for (const q of corpus.queries)
      retrievers.bm25.push(toRow(q, await keyword.search(q.query, 10), 0));
    const text = new Map(chunks.map((c) => [`${c.docId}#${c.chunkIndex}`, c.text]));
    const pools: Pool[] = [];
    for (const q of corpus.queries)
      pools.push({
        ...q,
        candidates: (await search(q.query, 50)).map((h) => ({
          ...h,
          text: text.get(`${h.docId}#${h.chunkIndex}`) as string,
        })),
      });
    writeResult('pools-golden', pools);
  }

  await shutdownBridge();
  const ms = retrievers.pipeline.map((r) => r.ms);
  writeResult(`golden-${embedderKey()}-${variant()}${settingSuffix()}`, {
    embedder: embedderKey(),
    chunks: variant(),
    floor: floorOff() ? 'off' : 'shipped',
    denseWeight: denseWeight(),
    spec,
    corpus: corpus.info,
    anchors: denseRun.anchors,
    scale,
    ingest: {
      documents: files.length,
      chunks: stored,
      chunkChars: chunks.reduce((n, c) => n + c.text.length, 0),
      wallMs: ingest.wallMs,
      cpuMs: ingest.cpuMs,
    },
    embed: {
      ...embedStats,
      queries: {
        n: pipelineQueryEmbedMs.length,
        p50: median(pipelineQueryEmbedMs),
        p95: percentile(pipelineQueryEmbedMs, 95),
      },
    },
    queryMs: { p50: median(ms), p95: percentile(ms, 95) },
    sizes: {
      databaseBytes: treeBytes(store.dataDir),
      dimensions: (await vectorLength()) ?? 0,
    },
    memory: memoryMb(),
    load: { start: loadAtStart, end: load() },
    retrievers,
  });

  async function vectorLength(): Promise<number | undefined> {
    await useMode('semantic');
    return (await bridgeGenerateEmbedding(corpus.queries[0].query))?.embedding.length;
  }
});
