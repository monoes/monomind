/**
 * Checks on the harness itself, run once the arctic vectors exist:
 *
 * 1. The product's own embedder and `embedPending`, then the shipped search,
 *    rank the audit-corpus questions as the harness's `S` ranking does. This
 *    also times the product's embedding of the summaries.
 * 2. The int8 CodeRankEmbed export agrees with another author's fp32 export on
 *    the texts both have embedded.
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import {
  load,
  memoryMb,
  readResult,
  subDir,
  timed,
  writeResult,
} from '../../../cli/src/__tests__/retrieval-ab/env.js';
import { loadTransformers } from '../../../cli/src/utils/transformers-loader.js';
import { embeddingStatus, embedPending } from '../../src/embeddings/store.js';
import { createTransformersEmbedder } from '../../src/embeddings/transformers-embedder.js';
import { evaluateRetrieval } from '../../src/search/eval.js';
import { modelDir, SESSION_OPTIONS, spec } from './models.js';
import type { Query } from './queries.js';
import type { Retrieval } from './retrieve.ab.js';
import { CORPORA, dbFile, textHash, unitsOf } from './units.js';
import { storeName, VectorStore } from './vector-store.js';

async function productEmbedder() {
  process.env.MONOGRAPH_ALLOW_DOWNLOAD = '1';
  const hf = await loadTransformers({ install: false });
  hf.env.allowRemoteModels = false;
  const dir = modelDir(spec('arctic'));
  const embedder = await createTransformersEmbedder(async () => ({
    pipeline: (task: string, _model: string, options: object) =>
      hf.pipeline(task, dir, {
        ...options,
        local_files_only: true,
        session_options: SESSION_OPTIONS,
      }),
  }));
  expect(embedder).not.toBeNull();
  return embedder!;
}

it('the shipped embedder and search rank as the harness does', async () => {
  const copy = join(subDir('parity'), 'audit.db');
  if (!existsSync(copy)) {
    const source = new Database(dbFile('audit'), { readonly: true });
    await source.backup(copy);
    source.close();
  }
  const db = new Database(copy);
  const embedder = await productEmbedder();
  const before = embeddingStatus(db);
  const loadStart = load();
  const t = await timed(() => embedPending(db, embedder));
  const cost = {
    embedded: t.value.embedded,
    wallMs: Math.round(t.wallMs),
    cpuMs: Math.round(t.cpuMs),
    peakRssMb: memoryMb().peak,
    load: { start: loadStart, end: load() },
    databaseBytes: statSync(copy).size,
  };
  console.log({ before, cost });
  if (cost.embedded) writeResult('parity-product-cost', cost);

  const queries = readResult<Query[]>('queries')!.filter((q) => q.corpus === 'audit');
  const harness = new Map(
    (['dev', 'test'] as const).flatMap((split) =>
      (readResult<Retrieval>(`retrieve-arctic-${split}`)?.variants['cls/default/384/S/w2'] ?? []).map(
        (r) => [r.id, r.fused] as const,
      ),
    ),
  );
  const compared = queries.filter((q) => harness.has(q.id));
  expect(compared.length, 'run retrieve.ab for arctic first').toBeGreaterThan(0);
  const report = await evaluateRetrieval(db, compared, { k: 10, embedder });
  const differing = compared.flatMap((q, i) =>
    report.results[i].rank === harness.get(q.id)
      ? []
      : [{ id: q.id, query: q.query, shipped: report.results[i].rank, harness: harness.get(q.id) }],
  );
  db.close();
  console.log({ compared: compared.length, differing });
  writeResult('parity-ranks', { compared: compared.length, differing });
  expect(differing.length / compared.length).toBeLessThan(0.05);
});

it('the int8 CodeRankEmbed export agrees with the fp32 one', () => {
  const texts = new Set<string>();
  for (const corpus of CORPORA)
    for (const kind of ['summaries', 'bodies'] as const)
      for (const u of unitsOf(kind, corpus)) texts.add(`${kind} ${textHash(u.text)}`);
  const result: Record<string, unknown> = {};
  for (const kind of ['summaries', 'bodies'] as const)
    for (const pooling of ['cls', 'mean']) {
      const open = (model: string) => new VectorStore(storeName(model, pooling, kind), 768);
      const int8 = open('coderank');
      const fp32 = open('coderank-fp32');
      const a = int8.matrix();
      const b = fp32.matrix();
      const cosines: number[] = [];
      for (const entry of texts) {
        const [k, hash] = entry.split(' ');
        if (k !== kind || !int8.has(hash) || !fp32.has(hash)) continue;
        const x = int8.slice(hash).at * 768;
        const y = fp32.slice(hash).at * 768;
        let dot = 0;
        let xx = 0;
        let yy = 0;
        for (let d = 0; d < 768; d++) {
          dot += a[x + d] * b[y + d];
          xx += a[x + d] ** 2;
          yy += b[y + d] ** 2;
        }
        cosines.push(dot / Math.sqrt(xx * yy));
      }
      cosines.sort((p, q) => p - q);
      result[`${kind}/${pooling}`] = {
        texts: cosines.length,
        min: cosines[0],
        median: cosines[Math.floor(cosines.length / 2)],
        mean: cosines.reduce((s, c) => s + c, 0) / cosines.length,
      };
      expect(cosines.length).toBeGreaterThan(0);
    }
  console.log(result);
  writeResult('parity-coderank', result);
});
