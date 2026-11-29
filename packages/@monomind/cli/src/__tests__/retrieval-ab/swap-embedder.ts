/**
 * Puts a candidate embedding model behind the product's own loader, so the
 * ingest and search code under test is the shipped code. Document vectors are
 * cached on disk by text; query vectors never are, so query time is real.
 *
 * The product embeds queries and documents through one function. A model that
 * asks for different prefixes is told which is which by `registerQueries`.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as Search from '../../memory/memory-bridge-search.js';
import type * as Loader from '../../utils/transformers-loader.js';
import { loadEmbed } from './embed-model.js';
import { memoryMb, modelsDir, subDir, timed } from './env.js';
import { EMBEDDERS, pick } from './models.js';

export const embedderKey = (): string => process.env.MONOMIND_AB_EMBEDDER ?? 'gte';

export const embedStats = {
  loadMs: 0,
  rssBeforeLoadMb: 0,
  rssAfterLoadMb: 0,
  /** Texts embedded now, and what that cost; cache hits cost nothing. */
  documents: { texts: 0, chars: 0, wallMs: 0, cpuMs: 0, cacheHits: 0 },
  queries: { wallMs: [] as number[], cpuMs: 0 },
};

const queries = new Set<string>();
export function registerQueries(list: string[]): void {
  for (const q of list) queries.add(q);
}

type Embed = (text: string) => Promise<{ data: Float32Array }>;
let extractor: Promise<Embed> | undefined;

function vectorCache(): { get(k: string): Float32Array | undefined; set: typeof save } {
  const file = join(subDir('vectors'), `${embedderKey()}.ndjson`);
  const known = new Map<string, Float32Array>();
  for (const line of existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []) {
    if (!line) continue;
    const { k, v } = JSON.parse(line) as { k: string; v: string };
    const bytes = new Uint8Array(Buffer.from(v, 'base64'));
    known.set(k, new Float32Array(bytes.buffer));
  }
  return { get: (k) => known.get(k), set: save };
  function save(k: string, vector: Float32Array): void {
    known.set(k, vector);
    const v = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64');
    appendFileSync(file, `${JSON.stringify({ k, v })}\n`);
  }
}

async function createEmbedder(hf: Loader.Transformers): Promise<Embed> {
  const spec = pick(EMBEDDERS, embedderKey());
  embedStats.rssBeforeLoadMb = memoryMb().rss;
  const loading = await timed(() => loadEmbed(hf, spec));
  const embed = loading.value;
  embedStats.loadMs = loading.wallMs;
  embedStats.rssAfterLoadMb = memoryMb().rss;
  const cache = vectorCache();

  return async (text: string) => {
    if (queries.has(text)) {
      const t = await timed(() => embed(spec.queryPrefix + text));
      embedStats.queries.wallMs.push(t.wallMs);
      embedStats.queries.cpuMs += t.cpuMs;
      return { data: t.value };
    }
    const input = spec.documentPrefix + text;
    const key = createHash('sha256').update(input).digest('hex');
    const hit = cache.get(key);
    if (hit) {
      embedStats.documents.cacheHits++;
      return { data: hit };
    }
    const t = await timed(() => embed(input));
    const d = embedStats.documents;
    d.texts++;
    d.chars += input.length;
    d.wallMs += t.wallMs;
    d.cpuMs += t.cpuMs;
    cache.set(key, t.value);
    return { data: t.value };
  };
}

/** `vi.mock` factory for `memory/memory-bridge-search.js`: whatever is searched
 *  for is a query, the gate cases' own queries included. */
export function swapSearch(actual: typeof Search): typeof Search {
  return {
    ...actual,
    bridgeSearchEntries: (options) => {
      registerQueries([options.query]);
      return actual.bridgeSearchEntries(options);
    },
  };
}

/** `vi.mock` factory for `utils/transformers-loader.js`. The returned object has
 *  no `env`, so the product skips its check for the shipped model's files. */
export function swapLoader(actual: typeof Loader): typeof Loader {
  return {
    ...actual,
    loadTransformers: async () => {
      const hf = await actual.loadTransformers({ install: false });
      hf.env.cacheDir = modelsDir();
      hf.env.allowRemoteModels = false;
      return { pipeline: () => (extractor ??= createEmbedder(hf)) };
    },
  };
}
