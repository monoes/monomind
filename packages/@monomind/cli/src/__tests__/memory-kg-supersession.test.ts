/**
 * Fact supersession in the memory knowledge graph (#905): single-valued slots,
 * explicit supersedes/invalidate, the shared "current only" filter, rollback of
 * closures, and the trust rules (only asserted claims close a fact).
 *
 * Runs against the real SQLite backend in keyword mode, in a temporary store.
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { bridgeGetEntry, bridgeListEntries, bridgeStoreEntry } from '../memory/memory-bridge.js';
import { getEntry, listEntries, searchEntries } from '../memory/memory-initializer.js';
import {
  KG_EDGES_NS,
  KG_NODES_NS,
  type KgEdgeInput,
  kgConsolidateCandidates,
  kgIngest,
  kgPromote,
  kgRebuildIndex,
  kgRollback,
  kgSearch,
} from '../memory/memory-kg.js';
import { tempStoreDir } from './temp-store.js';

const PRIOR_NO_EMBEDDINGS = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';

const ROOT = tempStoreDir('kg-supersede-');
let store = '';
let stores = 0;

beforeEach(() => {
  store = join(ROOT, `s${++stores}`);
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  if (PRIOR_NO_EMBEDDINGS === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = PRIOR_NO_EMBEDDINGS;
});

type Extra = Partial<KgEdgeInput>;

/** `Billing <relation> <target>`, asserted by `origin`. */
async function fact(
  target: string,
  origin: string,
  extra: Extra = {},
  options: Partial<Parameters<typeof kgIngest>[0]> = {},
) {
  const res = await kgIngest({
    nodes: [],
    edges: [{ source: 'Billing', relation: 'primary_database', target, ...extra }],
    originRef: origin,
    dbPath: store,
    ...options,
  });
  expect(res.success).toBe(true);
  return res;
}

const single = { singleValued: true };

async function search(options: Partial<Parameters<typeof kgSearch>[0]> = {}) {
  const res = await kgSearch({ query: 'Billing', dbPath: store, ...options });
  expect(res.success).toBe(true);
  return res;
}

const targets = async (options: Partial<Parameters<typeof kgSearch>[0]> = {}) =>
  (await search(options)).triplets.map((t) => t.target).sort();

async function edgeRow(target: string, namespace = KG_EDGES_NS) {
  const listed = await bridgeListEntries({ namespace, limit: 100, dbPath: store });
  const row = listed?.entries.find((e) => e.metadata.target_name === target);
  if (!row) throw new Error(`no edge to ${target}`);
  return row;
}

describe('single-valued slots', () => {
  it('closes the old value, keeps it, and shows it only with history', async () => {
    await fact('MySQL', 'o:old', single);
    const between = Date.now();
    await new Promise((r) => setTimeout(r, 5));
    const res = await fact('PostgreSQL', 'o:new', single);

    const replaced = await edgeRow('PostgreSQL');
    expect(res.superseded).toEqual([
      expect.objectContaining({ key: (await edgeRow('MySQL')).key, supersededBy: replaced.key }),
    ]);
    expect(await targets()).toEqual(['PostgreSQL']);
    const history = await search({ includeHistory: true });
    expect(history.triplets.map((t) => t.target).sort()).toEqual(['MySQL', 'PostgreSQL']);
    const old = history.triplets.find((t) => t.target === 'MySQL');
    expect(old?.validTo).toEqual(expect.any(Number));
    expect(old?.supersededBy).toBe(replaced.key);
    expect(history.context).toMatch(/MySQL.*\[closed /);
    expect(await targets({ asOf: between })).toEqual(['MySQL']);
    expect(await targets({ asOf: Date.now() + 1000 })).toEqual(['PostgreSQL']);
  });

  it('keeps every value of a relation nobody declared single-valued', async () => {
    const multi = { relation: 'depends_on' };
    await fact('MySQL', 'o:a', multi);
    await fact('PostgreSQL', 'o:b', multi);
    expect(await targets()).toEqual(['MySQL', 'PostgreSQL']);
  });

  it('stays declared: a later asserted value closes it without repeating the flag', async () => {
    await fact('MySQL', 'o:a', single);
    await fact('PostgreSQL', 'o:b');
    expect(await targets()).toEqual(['PostgreSQL']);
  });

  it('treats each qualifier as its own slot', async () => {
    await fact('MySQL', 'o:a', { ...single, qualifier: 'staging' });
    await fact('MySQL', 'o:a', { ...single, qualifier: 'production' });
    await fact('PostgreSQL', 'o:b', { ...single, qualifier: 'production' });

    const found = (await search()).triplets.map((t) => `${t.qualifier}:${t.target}`).sort();
    expect(found).toEqual(['production:PostgreSQL', 'staging:MySQL']);
  });

  it('finds the slot through the derived index once it is built', async () => {
    await fact('MySQL', 'o:a', single);
    expect((await kgRebuildIndex({ dbPath: store })).success).toBe(true);
    await fact('PostgreSQL', 'o:b', single);
    expect(await targets()).toEqual(['PostgreSQL']);
    await kgRollback({ originRef: 'o:b', dbPath: store });
    expect(await targets()).toEqual(['MySQL']);
  });

  it('flags two values asserted in one call and closes neither', async () => {
    await fact('Oracle', 'o:a', single);
    const res = await kgIngest({
      nodes: [],
      edges: ['MySQL', 'PostgreSQL'].map((target) => ({
        source: 'Billing',
        relation: 'primary_database',
        target,
        ...single,
      })),
      originRef: 'o:b',
      dbPath: store,
    });

    expect(res.superseded).toBeUndefined();
    expect(res.contested).toHaveLength(2);
    const found = (await search()).triplets;
    expect(found.map((t) => `${t.target}:${t.conflict === true}`).sort()).toEqual([
      'MySQL:true',
      'Oracle:false',
      'PostgreSQL:true',
    ]);

    // The calling agent settles it by asserting one value.
    await fact('PostgreSQL', 'o:c');
    const settled = (await search()).triplets;
    expect(settled.map((t) => t.target)).toEqual(['PostgreSQL']);
    expect(settled[0].conflict).toBeUndefined();
  });
});

describe('rollback', () => {
  it('restores the closed fact when the superseding origin is withdrawn', async () => {
    await fact('MySQL', 'o:old', single);
    await fact('PostgreSQL', 'o:new', single);

    const res = await kgRollback({ originRef: 'o:new', dbPath: store });

    expect(res).toMatchObject({ success: true, reopened: 1 });
    expect(await targets()).toEqual(['MySQL']);
    expect(await targets({ includeHistory: true })).toEqual(['MySQL']);
    const row = await edgeRow('MySQL');
    expect(row.metadata.valid_to).toBeNull();
    expect(row.metadata.superseded_by).toBeUndefined();
    expect(row.metadata.origin_refs).toEqual(['o:old']);
  });

  it('keeps a fact closed while another value still supersedes it', async () => {
    await fact('MySQL', 'o:a', single);
    await fact('PostgreSQL', 'o:b', single);
    await fact('SQLite', 'o:c', single);

    await kgRollback({ originRef: 'o:b', dbPath: store });
    expect(await targets()).toEqual(['SQLite']);
    await kgRollback({ originRef: 'o:c', dbPath: store });
    expect(await targets()).toEqual(['MySQL']);
  });

  it('reopens a value asserted again, and closes it when that is withdrawn', async () => {
    await fact('MySQL', 'o:a', single);
    await fact('PostgreSQL', 'o:b', single);
    await fact('MySQL', 'o:a', single);
    expect(await targets()).toEqual(['MySQL']);

    await fact('PostgreSQL', 'o:c', single);
    await fact('MySQL', 'o:d', single);
    expect(await targets()).toEqual(['MySQL']);
    await kgRollback({ originRef: 'o:d', dbPath: store });
    expect(await targets()).toEqual(['PostgreSQL']);
  });

  it('deletes a closed fact once nothing asserts it any more', async () => {
    await fact('MySQL', 'o:old', single);
    await fact('PostgreSQL', 'o:new', single);
    await kgRollback({ originRef: 'o:old', dbPath: store });
    expect(await targets({ includeHistory: true })).toEqual(['PostgreSQL']);
  });
});

describe('which fact replaced a closed one', () => {
  const replacedBy = async (target: string) => (await edgeRow(target)).metadata.superseded_by;
  const keyOf = async (target: string) => (await edgeRow(target)).key;

  it('names the value that closed it, not one asserted after that', async () => {
    await fact('MySQL', 'o:a', single);
    await fact('PostgreSQL', 'o:b', single);
    const closedAt = (await edgeRow('MySQL')).metadata.valid_to;
    await fact('SQLite', 'o:c', single);

    expect(await replacedBy('MySQL')).toBe(await keyOf('PostgreSQL'));
    expect(await replacedBy('PostgreSQL')).toBe(await keyOf('SQLite'));
    expect((await edgeRow('MySQL')).metadata.valid_to).toBe(closedAt);
  });

  it('does not name a value asserted again for facts closed before it came back', async () => {
    await fact('MySQL', 'o:a', single);
    await fact('PostgreSQL', 'o:b', single);
    await fact('SQLite', 'o:c', single);
    await fact('MySQL', 'o:d', single);

    expect(await replacedBy('MySQL')).toBeUndefined();
    expect(await replacedBy('SQLite')).toBe(await keyOf('MySQL'));
    expect(await replacedBy('PostgreSQL')).toBe(await keyOf('SQLite'));
  });

  it('names the next replacement once the first is rolled back', async () => {
    await fact('MySQL', 'o:a', single);
    await fact('PostgreSQL', 'o:b', single);
    await fact('SQLite', 'o:c', single);
    await kgRollback({ originRef: 'o:b', dbPath: store });

    expect(await replacedBy('MySQL')).toBe(await keyOf('SQLite'));
  });

  const retire = { source: 'Billing', relation: 'primary_database', target: 'MySQL' };

  it('names the new value when the same call also invalidates the old one', async () => {
    await fact('MySQL', 'o:a', single);
    await fact('PostgreSQL', 'o:b', single, { invalidate: [retire] });

    expect(await targets()).toEqual(['PostgreSQL']);
    expect(await replacedBy('MySQL')).toBe(await keyOf('PostgreSQL'));
  });

  it('names nothing for a fact that was invalidated before a value followed', async () => {
    await fact('MySQL', 'o:a', single);
    await kgIngest({
      nodes: [],
      edges: [],
      invalidate: [retire],
      originRef: 'o:gone',
      dbPath: store,
    });
    await fact('PostgreSQL', 'o:b', single);

    expect(await replacedBy('MySQL')).toBeUndefined();
  });
});

describe('only asserted claims close a fact', () => {
  for (const method of ['heuristic', 'consolidated'] as const) {
    it(`a ${method} value is flagged and the asserted one is untouched`, async () => {
      await fact('MySQL', 'o:a', single);
      const [before] = (await search()).triplets;

      const res = await fact('PostgreSQL', 'o:b', single, { method });

      expect(res.superseded).toBeUndefined();
      expect(res.contested).toHaveLength(1);
      const found = (await search()).triplets;
      const stated = found.find((t) => t.target === 'MySQL');
      expect(stated?.score).toBeCloseTo(before.score, 9);
      expect(stated?.conflict).toBeUndefined();
      const guess = found.find((t) => t.target === 'PostgreSQL');
      expect(guess?.conflict).toBe(true);
      expect(guess?.score).toBeLessThan(stated?.score ?? 0);
    });

    it(`a ${method} claim does not reopen a closed value`, async () => {
      await fact('MySQL', 'o:a', single);
      await fact('PostgreSQL', 'o:b', single);
      await fact('MySQL', 'o:c', single, { method });
      await fact('MySQL', 'o:a', single, { method });
      expect(await targets()).toEqual(['PostgreSQL']);
    });

    it(`a ${method} claim cannot declare a slot single-valued`, async () => {
      const multi = { relation: 'depends_on' };
      await fact('MySQL', 'o:a', { ...single, ...multi }, { method });
      await fact('PostgreSQL', 'o:b', multi);
      expect(await targets()).toEqual(['MySQL', 'PostgreSQL']);
    });

    it(`a ${method} call cannot invalidate or supersede`, async () => {
      await fact('MySQL', 'o:a');
      const ref = { source: 'Billing', relation: 'primary_database', target: 'MySQL' };
      const res = await fact(
        'PostgreSQL',
        'o:b',
        { supersedes: [ref] },
        { method, invalidate: [ref] },
      );
      expect(res.closuresRefused).toHaveLength(2);
      expect(await targets()).toEqual(['MySQL', 'PostgreSQL']);
    });

    it(`a ${method} claim never replaces an asserted description`, async () => {
      const node = (description: string, originRef: string, m?: typeof method) =>
        kgIngest({
          nodes: [{ name: 'Billing', description }],
          originRef,
          method: m,
          dbPath: store,
        });
      await node('Invoices merchants.', 'o:a');
      await node('Invoices merchants. Facts: x; y', 'o:b', method);
      await node('guessed', 'o:a', method);

      const listed = await bridgeListEntries({ namespace: KG_NODES_NS, dbPath: store });
      expect(listed?.entries[0].metadata).toMatchObject({
        description: 'Invoices merchants.',
        method: 'asserted',
      });
    });
  }
});

describe('explicit supersedes and invalidate', () => {
  const ref = (target: string) => ({ source: 'Billing', relation: 'depends_on', target });
  const dep = (target: string, origin: string, extra: Extra = {}) =>
    fact(target, origin, { relation: 'depends_on', ...extra });

  it('closes the named fact of a multi-valued relation and no other', async () => {
    await dep('Redis', 'o:a');
    await dep('Kafka', 'o:a');
    await dep('RabbitMQ', 'o:b', { supersedes: [ref('Kafka')] });
    expect(await targets()).toEqual(['RabbitMQ', 'Redis']);
    await kgRollback({ originRef: 'o:b', dbPath: store });
    expect(await targets()).toEqual(['Kafka', 'Redis']);
  });

  it('invalidates without a replacement, reversibly', async () => {
    await dep('Redis', 'o:a');
    const res = await kgIngest({
      nodes: [],
      invalidate: [ref('Redis')],
      originRef: 'o:b',
      dbPath: store,
    });
    expect(res.superseded).toHaveLength(1);
    expect(await targets()).toEqual([]);
    expect(await targets({ includeHistory: true })).toEqual(['Redis']);
    await kgRollback({ originRef: 'o:b', dbPath: store });
    expect(await targets()).toEqual(['Redis']);
  });

  it('says what it could not close', async () => {
    await dep('Redis', 'o:a');
    const res = await kgIngest({
      nodes: [],
      edges: [{ ...ref('Kafka'), supersedes: [ref('Kafka')] }],
      invalidate: [ref('Nothing')],
      originRef: 'o:b',
      dbPath: store,
    });
    expect(res.closuresRefused).toHaveLength(2);
    expect(await targets()).toEqual(['Kafka', 'Redis']);
  });
});

describe('rewording', () => {
  it('leaves the score unchanged and is not a conflict', async () => {
    await fact('MySQL', 'o:a', { description: 'Billing uses MySQL' });
    const [before] = (await search()).triplets;
    await fact('MySQL', 'o:b', { description: 'Billing runs on MySQL' });
    const [after] = (await search()).triplets;
    expect(after.score).toBeCloseTo(before.score, 9);
    expect(after.conflict).toBeUndefined();
  });

  it('ignores a conflict flag the old string comparison left behind', async () => {
    await fact('MySQL', 'o:a');
    const row = await edgeRow('MySQL');
    await bridgeStoreEntry({
      key: row.key,
      value: row.content,
      namespace: KG_EDGES_NS,
      dbPath: store,
      upsert: true,
      generateEmbeddingFlag: false,
      metadata: { ...row.metadata, conflict: true },
    });
    expect((await search()).triplets[0].conflict).toBeUndefined();
  });
});

describe('every read path leaves closed facts out by default', () => {
  async function superseded() {
    await fact('MySQL', 'o:old', single);
    await fact('PostgreSQL', 'o:new', single);
    return (await edgeRow('MySQL')).key;
  }

  it('get by id', async () => {
    const key = await superseded();
    const read = { key, namespace: KG_EDGES_NS, dbPath: store };
    expect((await getEntry(read)).found).toBe(false);
    expect((await getEntry({ ...read, includeHistory: true })).found).toBe(true);
    // The graph's own reads still reach the row.
    expect((await bridgeGetEntry(read))?.found).toBe(true);
  });

  it('list', async () => {
    const key = await superseded();
    const read = { namespace: KG_EDGES_NS, limit: 100, dbPath: store };
    expect((await listEntries(read)).entries.map((e) => e.key)).not.toContain(key);
    expect((await listEntries(read)).entries).toHaveLength(1);
    const all = await listEntries({ ...read, includeHistory: true });
    expect(all.entries.map((e) => e.key)).toContain(key);
  });

  it('search', async () => {
    const key = await superseded();
    for (const namespace of [KG_EDGES_NS, undefined]) {
      const read = { query: 'Billing primary_database MySQL', namespace, dbPath: store };
      const now = await searchEntries({ ...read, threshold: 0 });
      expect(now.results.map((r) => r.key)).not.toContain(key);
      const all = await searchEntries({ ...read, threshold: 0, includeHistory: true });
      expect(all.results.map((r) => r.key)).toContain(key);
    }
  });

  it('consolidation candidates', async () => {
    await superseded();
    const [billing] = await kgConsolidateCandidates({ minEdges: 1, dbPath: store });
    expect(billing.edgeCount).toBe(1);
    expect(billing.neighborhood.join(' ')).not.toContain('MySQL');
  });

  it('promotion, which also keeps how each claim was obtained', async () => {
    const from = { org: 'acme' };
    await fact('MySQL', 'run:1', single, { scope: from });
    await fact('PostgreSQL', 'run:1', single, { scope: from });
    // The run's own correction: only the current value crosses.
    await fact('Kafka', 'run:1', { relation: 'depends_on' }, { scope: from, method: 'heuristic' });

    const res = await kgPromote({ originRef: 'run:1', from, dbPath: store });

    expect(res.success).toBe(true);
    const shared = (await search({ includeHistory: true })).triplets;
    expect(shared.map((t) => `${t.target}:${t.method}`).sort()).toEqual([
      'Kafka:heuristic',
      'PostgreSQL:asserted',
    ]);
  });

  it('promoting a newer value supersedes the shared one', async () => {
    await fact('MySQL', 'o:shared', single);
    const from = { org: 'acme' };
    await fact('PostgreSQL', 'run:2', single, { scope: from });
    await kgPromote({ originRef: 'run:2', from, dbPath: store });
    expect(await targets()).toEqual(['PostgreSQL']);
  });
});
