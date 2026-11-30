/**
 * Source chunks of knowledge-graph claims (#907): an asserted claim keeps the
 * document chunks it was read from, `kgSearch` returns them on a fact that
 * currently holds, and nothing inferred, disputed or closed points anywhere.
 *
 * Runs against the real SQLite backend in keyword mode, in temporary stores.
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bridgeListEntries, bridgeStoreEntry } from '../memory/memory-bridge.js';
import {
  KG_NODES_NS,
  type KgEdgeInput,
  kgIngest,
  kgRebuildIndex,
  kgRollback,
  kgSearch,
} from '../memory/memory-kg.js';
import { tempStoreDir } from './temp-store.js';

const PRIOR_NO_EMBEDDINGS = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';

const ROOT = tempStoreDir('kg-chunks-');
let store = '';
let stores = 0;

/** Two chunks of an indexed document, and an ordinary memory. */
const FIRST = `doc:${'a1'.repeat(32)}:0`;
const SECOND = `doc:${'a1'.repeat(32)}:1`;
let firstId = '';
let noteId = '';

beforeAll(async () => {
  const put = async (namespace: string, key: string) => {
    const res = await bridgeStoreEntry({ key, value: `text of ${key}`, namespace, upsert: true });
    expect(res?.success).toBe(true);
    return res?.id ?? '';
  };
  firstId = await put('knowledge:shared', FIRST);
  await put('knowledge:shared', SECOND);
  noteId = await put('patterns', 'a-note');
});

beforeEach(() => {
  store = join(ROOT, `s${++stores}`);
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  if (PRIOR_NO_EMBEDDINGS === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = PRIOR_NO_EMBEDDINGS;
});

async function fact(
  origin: string,
  extra: Partial<KgEdgeInput> = {},
  options: Partial<Parameters<typeof kgIngest>[0]> = {},
) {
  const res = await kgIngest({
    nodes: [],
    edges: [{ source: 'Billing', relation: 'depends_on', target: 'Ledger', ...extra }],
    originRef: origin,
    dbPath: store,
    ...options,
  });
  expect(res.success).toBe(true);
  return res;
}

async function chunksOf(target = 'Ledger', options: { includeHistory?: boolean } = {}) {
  const res = await kgSearch({ query: 'Billing', dbPath: store, ...options });
  expect(res.success).toBe(true);
  const hit = res.triplets.find((t) => t.target === target);
  expect(hit, `no fact about ${target}`).toBeDefined();
  return hit?.chunkIds;
}

describe('source chunks of a fact', () => {
  it('keeps chunk keys, and turns the ids of search results into keys', async () => {
    await fact('o:a', { chunkIds: [firstId, SECOND] });
    expect(await chunksOf()).toEqual([FIRST, SECOND]);
  });

  it('reports what names no document chunk, and stores the rest', async () => {
    const res = await fact('o:a', { chunkIds: [noteId, 'no-such-id', 'doc:short', FIRST] });
    expect(res.chunkIdsUnresolved).toEqual([noteId, 'no-such-id', 'doc:short']);
    expect(await chunksOf()).toEqual([FIRST]);
  });

  it('says nothing about chunks when none were given', async () => {
    const res = await fact('o:a');
    expect(res.chunkIdsUnresolved).toBeUndefined();
    expect(await chunksOf()).toBeUndefined();
  });

  it('gives the chunks to both endpoint entities, listed or not', async () => {
    await fact(
      'o:a',
      { chunkIds: [FIRST] },
      { nodes: [{ name: 'Billing', type: 'Service', description: 'Bills customers' }] },
    );
    const listed = await bridgeListEntries({ namespace: KG_NODES_NS, limit: 10, dbPath: store });
    const claims = (listed?.entries ?? []).map((e) => [
      e.metadata.name,
      (e.metadata.claims as { chunks?: string[] }[]).flatMap((c) => c.chunks ?? []),
    ]);
    expect(Object.fromEntries(claims)).toEqual({ Billing: [FIRST], Ledger: [FIRST] });
  });

  it('adds up the sources of one statement, and replaces them with a new one', async () => {
    await fact('o:a', { description: 'Billing reads the Ledger', chunkIds: [FIRST] });
    await fact('o:a', { description: 'Billing reads the Ledger', chunkIds: [SECOND] });
    expect(await chunksOf()).toEqual([FIRST, SECOND]);
    await fact('o:a', { description: 'Billing reads the Ledger' });
    expect(await chunksOf()).toEqual([FIRST, SECOND]);
    await fact('o:a', { description: 'Billing writes the Ledger', chunkIds: [SECOND] });
    expect(await chunksOf()).toEqual([SECOND]);
    // Different words with no source cite nothing.
    await fact('o:a', { description: 'Billing owns the Ledger' });
    expect(await chunksOf()).toBeUndefined();
  });

  it('joins the sources of several origins, and rollback withdraws one', async () => {
    await fact('o:a', { chunkIds: [FIRST] });
    await fact('o:b', { chunkIds: [SECOND] });
    expect(new Set(await chunksOf())).toEqual(new Set([FIRST, SECOND]));
    await kgRollback({ originRef: 'o:b', dbPath: store });
    expect(await chunksOf()).toEqual([FIRST]);
  });
});

describe('facts one step beyond the results', () => {
  const edge = (
    source: string,
    relation: string,
    target: string,
    chunkIds = [SECOND],
    singleValued = false,
  ) => ({ source, relation, target, chunkIds, singleValued });

  /** Billing → Ledger, and around the Ledger everything a search may meet. */
  async function neighbourhood() {
    const write = (originRef: string, edges: KgEdgeInput[], method?: 'heuristic') =>
      kgIngest({ nodes: [], edges, originRef, method, dbPath: store });
    await write('o:a', [edge('Billing', 'depends_on', 'Ledger', [FIRST])]);
    await write('o:a', [edge('Falcon', 'maintains', 'Ledger')]);
    await write('o:old', [edge('Ledger', 'hosted_in', 'Dublin', [SECOND], true)]);
    await write('o:new', [edge('Ledger', 'hosted_in', 'Osaka', [SECOND], true)]);
    await write('o:h', [edge('Ledger', 'mentioned_with', 'Rumour')], 'heuristic');
    await write('o:a', [{ source: 'Ledger', relation: 'part_of', target: 'Unsourced' }]);
  }

  const beyond = async (options: Partial<Parameters<typeof kgSearch>[0]> = {}) => {
    // Only Billing matches the query, and only its own fact is a result.
    const res = await kgSearch({ query: 'Billing', dbPath: store, limit: 1, ...options });
    expect(res.triplets.map((t) => t.target)).toEqual(['Ledger']);
    return res;
  };

  it('returns the citing facts around the far end, and nothing closed or inferred', async () => {
    await neighbourhood();
    const res = await beyond({ followSources: true });
    expect(res.neighbours?.map((n) => n.fact).sort()).toEqual([
      'Falcon maintains Ledger',
      'Ledger hosted_in Osaka',
    ]);
    expect(res.neighbours?.every((n) => n.from === res.triplets[0].key)).toBe(true);
    expect(res.neighbours?.[0].chunkIds).toEqual([SECOND]);
    expect(res.context).not.toContain('Falcon');
  });

  it('reads the same facts through the adjacency index', async () => {
    await neighbourhood();
    const scanned = (await beyond({ followSources: true })).neighbours;
    expect((await kgRebuildIndex({ dbPath: store })).success).toBe(true);
    const indexed = (await beyond({ followSources: true })).neighbours;
    expect(indexed?.map((n) => n.key).sort()).toEqual(scanned?.map((n) => n.key).sort());
  });

  it('returns none unasked, or for a read of the past', async () => {
    await neighbourhood();
    expect((await beyond()).neighbours).toBeUndefined();
    expect((await beyond({ followSources: true, asOf: Date.now() })).neighbours).toBeUndefined();
  });
});

describe('what never points at a chunk', () => {
  it('an inferred fact', async () => {
    await fact('o:h', { chunkIds: [FIRST] }, { method: 'heuristic' });
    expect(await chunksOf()).toBeUndefined();
  });

  it('an inferred claim on a stated fact', async () => {
    await fact('o:a');
    await fact('o:h', { chunkIds: [FIRST] }, { method: 'heuristic' });
    expect(await chunksOf()).toBeUndefined();
  });

  it('a closed fact, in a history read too', async () => {
    const slot = { relation: 'primary_database', singleValued: true };
    await fact('o:old', { ...slot, target: 'MySQL', chunkIds: [FIRST] });
    await fact('o:new', { ...slot, target: 'Postgres', chunkIds: [SECOND] });
    expect(await chunksOf('MySQL', { includeHistory: true })).toBeUndefined();
    expect(await chunksOf('Postgres', { includeHistory: true })).toEqual([SECOND]);
  });

  it('a disputed fact', async () => {
    const edge = { source: 'Billing', relation: 'primary_database', singleValued: true };
    // Two values of one slot in one call: neither is closed, both are disputed.
    await kgIngest({
      nodes: [],
      edges: [
        { ...edge, target: 'Postgres', chunkIds: [FIRST] },
        { ...edge, target: 'MySQL', chunkIds: [SECOND] },
      ],
      originRef: 'o:a',
      dbPath: store,
    });
    const res = await kgSearch({ query: 'Billing', dbPath: store });
    expect(res.triplets.map((t) => [t.conflict, t.chunkIds])).toEqual([
      [true, undefined],
      [true, undefined],
    ]);
  });
});
