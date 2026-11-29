// Issue #898: ordinary memory entries disappeared from semantic search after 7
// days (a silent default filter that keyword FTS hits escaped), and GC deleted
// entries only because nobody had recorded using them. Age is a ranking decay,
// the hard cut is opt-in per namespace, and both search paths behave the same.
//
// Real backend, fake embedder: text containing "partial" is a weaker semantic
// match (cosine 0.6) than anything else (cosine 1).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteBackend } from '@monoes/memory';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  bridgeApplyFeedback,
  bridgeConsolidate,
  bridgeGetEntry,
  bridgeRecordUsage,
  bridgeSearchEntries,
  bridgeStoreEntry,
  shutdownBridge,
} from '../memory/memory-bridge.js';

vi.mock('../utils/transformers-loader.js', () => ({
  loadTransformers: async () => ({
    pipeline: async () => async (text: string) => ({
      data: text.includes('partial') ? [0.6, 0.8] : [1, 0],
    }),
  }),
}));

const DAY = 86_400_000;
const ENV_KEYS = [
  'MONOMIND_GLOBAL_BRAIN_DIR',
  'MONOMIND_NO_LOCAL_EMBEDDINGS',
  'MONOMIND_RERANKER',
  'MONOMIND_BM25',
] as const;
const priorEnv = ENV_KEYS.map((k) => [k, process.env[k]] as const);

let root: string;
let store: string;

beforeAll(async () => {
  await shutdownBridge();
  root = mkdtempSync(join(tmpdir(), 'mm-memory-age-'));
  store = join(root, 'brain');
  mkdirSync(join(root, '.monomind'), { recursive: true });
  // The bridge accepts dbPaths inside the global brain; automem config is read from cwd.
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = store;
  delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  process.env.MONOMIND_RERANKER = '0';
  process.env.MONOMIND_BM25 = '0';
  vi.spyOn(process, 'cwd').mockReturnValue(root);
});

afterEach(() => {
  rmSync(join(root, '.monomind', 'automem-config.json'), { force: true });
});

afterAll(async () => {
  await shutdownBridge();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
  for (const [key, value] of priorEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function configure(scaffold: Record<string, unknown>): void {
  writeFileSync(join(root, '.monomind', 'automem-config.json'), JSON.stringify({ scaffold }));
}

/** Run `fn` as if the clock stood `ageDays` in the past. */
async function daysAgo<T>(ageDays: number, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - ageDays * DAY });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

async function storeAged(
  namespace: string,
  key: string,
  ageDays: number,
  options: { content?: string; embed?: boolean } = {},
): Promise<string> {
  const res = await daysAgo(ageDays, () =>
    bridgeStoreEntry({
      namespace,
      key,
      value: options.content ?? `gateway timeout runbook ${key}`,
      generateEmbeddingFlag: options.embed ?? true,
      dbPath: store,
      upsert: true,
    }),
  );
  expect(res?.success).toBe(true);
  return res!.id;
}

const MODES = [
  { mode: 'semantic', embed: true, query: 'gateway timeout', method: 'semantic' },
  { mode: 'keyword (FTS5)', embed: false, query: 'gateway timeout', method: 'keyword-fallback' },
  // As on a store without FTS5: the backend counts no terms, so the rows are scanned.
  {
    mode: 'keyword (JS scan)',
    embed: false,
    query: 'gateway timeout',
    method: 'keyword-fallback',
    scan: true,
  },
];

describe.each(MODES)('age in $mode search', ({ mode, embed, query, method, scan }) => {
  let noIndex: { mockRestore(): void } | undefined;
  beforeAll(() => {
    if (scan) noIndex = vi.spyOn(SQLiteBackend.prototype, 'termMatches').mockResolvedValue(null);
  });
  afterAll(() => noIndex?.mockRestore());

  const ns = (name: string) => `${name}-${mode.replace(/[^a-z0-9]+/gi, '-')}`;
  const search = async (namespace: string) => {
    const res = await bridgeSearchEntries({ query, namespace, dbPath: store });
    if (res?.results.length) expect(res.searchMethod).toBe(method);
    if (scan) expect(SQLiteBackend.prototype.termMatches).toHaveBeenCalled();
    return res?.results ?? [];
  };

  it.each(['patterns', 'notes'])('returns 8-day and 1-year old %s entries', async (name) => {
    await storeAged(ns(name), 'eight-days', 8, { embed });
    await storeAged(ns(name), 'one-year', 365, { embed });

    const keys = (await search(ns(name))).map((r) => r.key);

    expect(keys.sort()).toEqual(['eight-days', 'one-year']);
  });

  it('ranks the newer of two equal matches first without changing scores', async () => {
    await storeAged(ns('rank'), 'older', 365, { embed });
    await storeAged(ns('rank'), 'newer', 1, { embed });

    const results = await search(ns('rank'));

    expect(results.map((r) => r.key)).toEqual(['newer', 'older']);
    expect(results[1].score).toBeCloseTo(results[0].score, 5);
  });

  it('measures age from the last use, not from creation', async () => {
    await storeAged(ns('used'), 'idle', 30, { embed });
    const id = await storeAged(ns('used'), 'used', 365, { embed });
    await bridgeRecordUsage({ entryIds: [id], dbPath: store });

    expect((await search(ns('used'))).map((r) => r.key)).toEqual(['used', 'idle']);
  });

  it('cuts old entries only in a namespace that opted in', async () => {
    await storeAged(ns('cut'), 'recent', 8, { embed });
    await storeAged(ns('cut'), 'expired', 15, { embed });
    const id = await storeAged(ns('cut'), 'revived', 365, { embed });
    await bridgeRecordUsage({ entryIds: [id], dbPath: store });
    await storeAged(ns('kept'), 'ancient', 365, { embed });
    configure({ staleDays: { [ns('cut')]: 14 } });

    expect((await search(ns('cut'))).map((r) => r.key).sort()).toEqual(['recent', 'revived']);
    expect((await search(ns('kept'))).map((r) => r.key)).toEqual(['ancient']);
  });

  it('ignores a global numeric staleDays', async () => {
    await storeAged(ns('legacy'), 'ancient', 365, { embed });
    configure({ staleDays: 7 });

    expect((await search(ns('legacy'))).map((r) => r.key)).toEqual(['ancient']);
  });
});

describe('age is a bounded ranking signal', () => {
  it('keeps an old strong match ahead of a fresh weak one', async () => {
    await storeAged('bounded', 'fresh-weak', 0, { content: 'partial gateway timeout note' });
    await storeAged('bounded', 'old-strong', 3650);

    const res = await bridgeSearchEntries({
      query: 'gateway timeout',
      namespace: 'bounded',
      dbPath: store,
    });

    expect(res?.results.map((r) => r.key)).toEqual(['old-strong', 'fresh-weak']);
  });

  it('does not decay when decayHalfLifeDays is 0', async () => {
    await storeAged('flat', 'older', 365);
    await storeAged('flat', 'newer', 1);
    configure({ decayHalfLifeDays: 0 });

    const res = await bridgeSearchEntries({
      query: 'gateway timeout',
      namespace: 'flat',
      dbPath: store,
    });

    // Without decay, equal semantic matches keep their retrieval (insertion) order.
    expect(res?.results.map((r) => r.key)).toEqual(['older', 'newer']);
  });
});

describe('consolidation needs recorded evidence to delete (#898)', () => {
  const NS = 'gc';
  const exists = async (key: string) =>
    (await bridgeGetEntry({ key, namespace: NS, dbPath: store }))?.found === true;
  const rate = (id: string, score: number, ageDays: number) =>
    daysAgo(ageDays, () => bridgeApplyFeedback({ entryIds: [id], score, dbPath: store }));

  it('keeps old entries whose usage was never recorded', async () => {
    await storeAged(NS, 'unrated-eight-days', 8, { embed: false });
    await storeAged(NS, 'unrated-one-year', 365, { embed: false });

    const res = await bridgeConsolidate({ namespace: 'all', maxEntries: 10_000, dbPath: store });

    expect(res).toMatchObject({ success: true, consolidated: 0 });
    expect(await exists('unrated-eight-days')).toBe(true);
    expect(await exists('unrated-one-year')).toBe(true);
  });

  it('deletes only old entries that were rated unhelpful', async () => {
    const bad = await storeAged(NS, 'rated-unhelpful', 30, { embed: false });
    await rate(bad, 0, 20);
    const good = await storeAged(NS, 'rated-helpful', 30, { embed: false });
    await rate(good, 1, 20);
    const revived = await storeAged(NS, 'unhelpful-but-used', 30, { embed: false });
    await rate(revived, 0, 20);
    await bridgeRecordUsage({ entryIds: [revived], dbPath: store });

    const res = await bridgeConsolidate({ namespace: NS, maxEntries: 10_000, dbPath: store });

    expect(res).toMatchObject({ success: true, consolidated: 1 });
    expect(await exists('rated-unhelpful')).toBe(false);
    expect(await exists('rated-helpful')).toBe(true);
    expect(await exists('unhelpful-but-used')).toBe(true);
  });
});
