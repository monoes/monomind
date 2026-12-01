/**
 * Embeds one kind of unit (`MG_AB_UNITS=summaries|bodies`) with one model and
 * records what it cost. Resumes: texts that already have a vector are skipped.
 * `MG_AB_LIMIT=n` stops after n texts, taken in hash order (a random sample),
 * to estimate the rest.
 */

import { loadavg } from 'node:os';
import { expect, it } from 'vitest';
import {
  load,
  memoryMb,
  readResult,
  timed,
  writeResult,
} from '../../../cli/src/__tests__/retrieval-ab/env.js';
import { loadEncoder, poolings } from './encoders.js';
import { spec } from './models.js';
import type { CorpusName } from './queries.js';
import { bodiesWanted, CORPORA, type Unit, type UnitKind, unitsOf } from './units.js';
import { storeName, VectorStore } from './vector-store.js';

export interface Segment {
  units: number;
  chars: number;
  vectors: number;
  wallMs: number;
  cpuMs: number;
  loadMs: number;
  batchChars: number;
  rssBeforeLoadMb: number;
  rssAfterLoadMb: number;
  peakRssMb: number;
  load: { start: number[]; end: number[]; mean1m: number };
}

const key = process.env.MG_AB_MODEL ?? 'arctic';
const kind = (process.env.MG_AB_UNITS ?? 'summaries') as UnitKind;
const limit = Number(process.env.MG_AB_LIMIT) || Infinity;
/** One corpus alone, billed apart. */
const only = process.env.MG_AB_CORPUS as CorpusName | undefined;
/** A batch holds at most this many texts, and this many characters once padded
 *  (`MG_AB_BATCH_CHARS` lowers the second to bound a large model's memory). */
const BATCH = {
  texts: kind === 'summaries' ? 32 : 16,
  chars: Number(process.env.MG_AB_BATCH_CHARS) || 16_000,
};

function* batches(units: Unit[]): Generator<Unit[]> {
  let batch: Unit[] = [];
  // Sorted by length, so little of a batch is padding.
  for (const u of units) {
    if (batch.length >= BATCH.texts || (batch.length + 1) * u.text.length > BATCH.chars) {
      if (batch.length) yield batch;
      batch = [];
    }
    batch.push(u);
  }
  if (batch.length) yield batch;
}

it(`embeds ${kind} with ${key}`, async () => {
  const s = spec(key);
  const stores = new Map(
    poolings(s).map((p) => [p, new VectorStore(storeName(key, p, kind), s.dim)]),
  );
  const unique = new Map<string, Unit>();
  for (const corpus of only ? [only] : CORPORA)
    for (const u of unitsOf(kind, corpus)) unique.set(u.hash, u);
  const pending = [...unique.values()]
    .filter((u) => [...stores.values()].some((store) => !store.has(u.hash)))
    .sort((a, b) => a.hash.localeCompare(b.hash))
    .slice(0, limit)
    .sort((a, b) => a.text.length - b.text.length);
  console.log(`${key} ${kind}: ${pending.length} of ${unique.size} texts to embed`);
  if (!pending.length) return;

  const rssBeforeLoadMb = memoryMb().rss;
  const loading = await timed(() => loadEncoder(s));
  const segment: Segment = {
    units: 0,
    chars: 0,
    vectors: 0,
    wallMs: 0,
    cpuMs: 0,
    loadMs: Math.round(loading.wallMs),
    batchChars: BATCH.chars,
    rssBeforeLoadMb,
    rssAfterLoadMb: memoryMb().rss,
    peakRssMb: 0,
    load: { start: load(), end: [], mean1m: 0 },
  };
  const bodies = kind === 'bodies' ? `-${bodiesWanted()}` : '';
  const name = `cost-${key}-${kind}${bodies}${only ? `-${only}` : ''}`;
  const earlier = readResult<Segment[]>(name) ?? [];
  const loads: number[] = [];
  let reported = performance.now();
  const save = () => {
    segment.peakRssMb = memoryMb().peak;
    segment.load.end = load();
    segment.load.mean1m = loads.reduce((a, b) => a + b, 0) / (loads.length || 1);
    writeResult(name, [...earlier, segment]);
  };
  for (const batch of batches(pending)) {
    const t = await timed(() => loading.value.documents(batch.map((u) => u.text)));
    segment.wallMs += t.wallMs;
    segment.cpuMs += t.cpuMs;
    t.value.forEach((encoded, i) => {
      for (const [pooling, store] of stores)
        if (!store.has(batch[i].hash))
          store.add(batch[i].hash, encoded.vectors, encoded.pooled[pooling]);
      segment.vectors += encoded.vectors;
    });
    segment.units += batch.length;
    segment.chars += batch.reduce((n, u) => n + u.text.length, 0);
    if (performance.now() - reported > 60_000) {
      reported = performance.now();
      loads.push(loadavg()[0]);
      save();
      console.log(
        `${segment.units}/${pending.length}, ${(segment.wallMs / 1000).toFixed(0)} s, ` +
          `${((100 * segment.chars) / pending.reduce((n, u) => n + u.text.length, 0)).toFixed(1)}% of the characters, ` +
          `peak ${memoryMb().peak} MB, load ${load()}`,
      );
    }
  }
  loads.push(loadavg()[0]);
  save();
  console.log(segment);
  expect(segment.units).toBe(pending.length);
});
