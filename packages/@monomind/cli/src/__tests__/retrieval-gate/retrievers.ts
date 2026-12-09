/**
 * The retrievers compared over the question set: the product pipeline, each
 * single retriever on its own, and the placebos that show what the numbers are
 * worth.
 */

import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { chunkDocument, enrichChunks } from '../../knowledge/document-chunking.js';
import { searchKnowledge } from '../../knowledge/document-pipeline.js';
import { dedupeByDoc, type QueryOutcome, scoreQuery } from '../../knowledge/eval/metrics.js';
import { Bm25Retriever, type EvalChunk, type RawHit } from '../../knowledge/eval/retrievers.js';
import { bridgeGenerateEmbedding } from '../../memory/memory-bridge.js';
import { seededRandom } from './stats.js';
import { type GateStore, ingestText, useMode } from './store.js';

export interface Doc {
  id: string;
  title: string;
  heading: string;
  body: string;
}

export interface Question {
  id: string;
  query: string;
  relevant: string[];
  /** A string of the answer, as the document spells it. */
  answer: string;
}

const questionSet: {
  documents: Doc[];
  questions: Question[];
  unanswerable: string[];
  /** Questions in the corpus's own words that no document answers (#900). */
  nearMiss: { id: string; query: string }[];
} = JSON.parse(readFileSync(new URL('./questions.json', import.meta.url), 'utf8'));
export const {
  documents: DOCUMENTS,
  questions: QUESTIONS,
  unanswerable: UNANSWERABLE,
  nearMiss: NEAR_MISS,
} = questionSet;

/** Every n-th document is ingested without vectors: the corpus is hybrid. */
const UNEMBEDDED_EVERY = 5;
/** Excerpts a caller reads; token and answer figures are over these. */
const TOP_EXCERPTS = 5;

export interface Outcome extends QueryOutcome {
  /** Text of the top excerpts, as the retriever would hand it to a model. */
  excerptTokens: number;
  answerInExcerpt: boolean;
}

interface Hit extends RawHit {
  text: string;
}

export const render = (d: Doc): string => `# ${d.title}\n\n## ${d.heading}\n\n${d.body}\n`;

/** Each document under another document's title and heading. */
export function shuffleHeadings(docs: Doc[]): Doc[] {
  const shift = Math.floor(docs.length / 2);
  return docs.map((d, i) => {
    const other = docs[(i + shift) % docs.length];
    return { ...d, title: other.title, heading: other.heading };
  });
}

/** Ingest `docs`; returns the indexing time. Leaves the semantic path loaded. */
export async function index(store: GateStore, docs: Doc[]): Promise<number> {
  const unembedded = (i: number) => i % UNEMBEDDED_EVERY === UNEMBEDDED_EVERY - 1;
  let elapsed = 0;
  // The first ingest of a process loads modules; that is not indexing time.
  await useMode('keyword');
  await ingestText(store, 'warmup.md', '# Warm up\n\nNot part of the corpus.\n', 'warmup');
  for (const mode of ['keyword', 'semantic'] as const) {
    await useMode(mode);
    const started = performance.now();
    for (const [i, d] of docs.entries())
      if (unembedded(i) === (mode === 'keyword')) await ingestText(store, `${d.id}.md`, render(d));
    elapsed += performance.now() - started;
  }
  return elapsed;
}

async function run(search: (query: string) => Promise<Hit[]>): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (const q of QUESTIONS) {
    const started = performance.now();
    const hits = await search(q.query);
    const latencyMs = performance.now() - started;
    const top = hits.slice(0, TOP_EXCERPTS);
    outcomes.push({
      ...scoreQuery({
        queryId: q.id,
        query: q.query,
        relevant: q.relevant,
        ranked: dedupeByDoc(hits, 10),
        latencyMs,
      }),
      excerptTokens: Math.ceil(top.reduce((n, h) => n + h.text.length, 0) / 4),
      answerInExcerpt: top.some((h) => h.text.includes(q.answer)),
    });
  }
  return outcomes;
}

/** What `searchKnowledge` returns: vectors, keywords, filtering, as shipped. */
export async function pipelineSearch(store: GateStore, query: string): Promise<Hit[]> {
  const hits = await searchKnowledge(query, { rootDir: store.root, store: 'project', limit: 10 });
  return hits.map((h) => ({
    docId: (h.filePath.split('/').pop() ?? '').replace(/\.md$/, ''),
    chunkIndex: h.chunkIndex,
    score: h.similarity,
    text: h.text,
  }));
}

export const runPipeline = (store: GateStore): Promise<Outcome[]> =>
  run((query) => pipelineSearch(store, query));

async function chunkCorpus(): Promise<EvalChunk[]> {
  const chunks: EvalChunk[] = [];
  for (const d of DOCUMENTS) {
    const text = render(d);
    for (const c of enrichChunks(await chunkDocument(d.id, text), text, `${d.id}.md`))
      chunks.push({ docId: d.id, chunkIndex: c.chunkIndex, text: c.text });
  }
  return chunks;
}

async function embed(text: string): Promise<number[]> {
  const result = await bridgeGenerateEmbedding(text);
  expect(result, 'embedding model').not.toBeNull();
  return result?.embedding ?? [];
}

/** The single retrievers and the random placebo, over the same chunks. */
export async function runBaselines(): Promise<Record<'dense' | 'bm25' | 'random', Outcome[]>> {
  const chunks = await chunkCorpus();
  const byKey = new Map(chunks.map((c) => [`${c.docId}#${c.chunkIndex}`, c.text]));
  const withText = (hits: RawHit[]): Hit[] =>
    hits.map((h) => ({ ...h, text: byKey.get(`${h.docId}#${h.chunkIndex}`) ?? '' }));

  const vectors: number[][] = [];
  for (const c of chunks) vectors.push(await embed(c.text));
  const dense = await run(async (query) => {
    const q = await embed(query);
    const scored = chunks.map((c, i) => ({
      docId: c.docId,
      chunkIndex: c.chunkIndex,
      // Both sides are unit vectors.
      score: vectors[i].reduce((sum, x, j) => sum + x * q[j], 0),
    }));
    return withText(scored.sort((a, b) => b.score - a.score).slice(0, 10));
  });

  const keyword = new Bm25Retriever(chunks);
  const bm25 = await run(async (query) => withText(await keyword.search(query, 10)));

  const next = seededRandom(893);
  const random = await run(async () => {
    const order = chunks
      .map((c) => ({ docId: c.docId, chunkIndex: c.chunkIndex, score: next() }))
      .sort((a, b) => b.score - a.score);
    return withText(order.slice(0, 10));
  });
  return { dense, bm25, random };
}
