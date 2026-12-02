// #906: "uses", "utilizes" and "use" were three relations. Strict synonyms now
// share one name; anything else, negations included, is kept as written, and
// facts recorded earlier under another spelling are neither rewritten nor
// duplicated.

import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';

import { bridgeListEntries, bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import { kgIngest, kgNamespaces, kgSearch } from '../memory/memory-kg.js';
import { edgeKey } from '../memory/memory-kg-model.js';
import { canonicalRelation } from '../memory/memory-kg-relations.js';
import { tempStoreDir } from './temp-store.js';

const stores: string[] = [];
const newStore = () => {
  const dir = tempStoreDir('kg-relations-');
  stores.push(dir);
  return dir;
};

afterAll(async () => {
  await shutdownBridge();
  for (const dir of stores) rmSync(dir, { recursive: true, force: true });
});

const EDGES = kgNamespaces().edges;
const edges = async (dbPath: string) =>
  (await bridgeListEntries({ namespace: EDGES, limit: 100, dbPath }))!.entries;
const fact = (relation: string, target = 'MySQL', more: object = {}) => ({
  source: 'Billing',
  relation,
  target,
  ...more,
});
const ingest = (dbPath: string, originRef: string, edge: ReturnType<typeof fact>) =>
  kgIngest({ nodes: [], edges: [edge], originRef, dbPath });
const current = async (dbPath: string) =>
  (await kgSearch({ query: 'Billing', dbPath })).triplets.map((t) => `${t.relation} ${t.target}`);

/** An edge as an earlier release stored it, under the relation as written. */
async function asStoredBefore(dbPath: string, relation: string): Promise<string> {
  await ingest(dbPath, 'run:old', fact('placeholder_relation'));
  const [seed] = await edges(dbPath);
  const { src, dst } = seed.metadata as { src: string; dst: string };
  const key = edgeKey(src, relation, dst);
  await bridgeStoreEntry({
    key,
    value: `Billing ${relation} MySQL`,
    namespace: EDGES,
    dbPath,
    generateEmbeddingFlag: false,
    metadata: { ...seed.metadata, relation },
  });
  return key;
}

describe('relation vocabulary', () => {
  it.each([
    ['utilizes', 'uses'],
    ['Use', 'uses'],
    ['depends-on', 'depends_on'],
    ['dependsOn', 'depends_on'],
    ['depends upon', 'depends_on'],
    ['requires', 'depends_on'],
    ['relates_to', 'related_to'],
    ['invokes', 'calls'],
    ['includes', 'contains'],
  ])('maps %s to %s', (written, canonical) => {
    expect(canonicalRelation(written)).toBe(canonical);
  });

  it.each([
    'does_not_use',
    'no_longer_uses',
    'used_by',
    'fixed_by',
    'part_of',
    'primary_database',
    'reads_from',
    'constructor',
    '__proto__',
  ])('keeps %s', (relation) => {
    expect(canonicalRelation(relation)).toBe(relation);
  });

  it('stores one edge for synonyms and says which relations it renamed', async () => {
    const dbPath = newStore();
    const first = await ingest(dbPath, 'run:A', fact('utilizes'));
    const second = await ingest(dbPath, 'run:B', fact('uses'));

    expect(first.relationsMapped).toEqual(['utilizes -> uses']);
    expect(second.relationsMapped).toBeUndefined();
    const all = await edges(dbPath);
    expect(all.map((e) => [e.metadata.relation, e.metadata.origin_refs])).toEqual([
      ['uses', ['run:A', 'run:B']],
    ]);
  });

  it('keeps a negation as its own fact', async () => {
    const dbPath = newStore();
    await ingest(dbPath, 'run:A', fact('uses'));
    await ingest(dbPath, 'run:B', fact('does not use'));
    expect((await edges(dbPath)).map((e) => e.metadata.relation).sort()).toEqual([
      'does_not_use',
      'uses',
    ]);
  });

  it('merges into an edge stored earlier under the same spelling, without renaming it', async () => {
    const dbPath = newStore();
    const key = await asStoredBefore(dbPath, 'utilizes');
    await ingest(dbPath, 'run:new', fact('utilizes'));

    const matching = (await edges(dbPath)).filter(
      (e) => e.metadata.relation !== 'placeholder_relation',
    );
    expect(matching.map((e) => [e.key, e.metadata.relation])).toEqual([[key, 'utilizes']]);
    expect(matching[0].metadata.origin_refs).toContain('run:new');
  });

  it('replaces a single-valued value recorded under another spelling', async () => {
    const dbPath = newStore();
    await asStoredBefore(dbPath, 'depends-on');
    const res = await ingest(
      dbPath,
      'run:new',
      fact('depends_on', 'PostgreSQL', { singleValued: true }),
    );
    expect(res.superseded?.map((s) => s.fact)).toEqual(['Billing depends-on MySQL']);
    expect(await current(dbPath)).toContain('depends_on PostgreSQL');
    expect(await current(dbPath)).not.toContain('depends-on MySQL');
  });

  it.each([
    // Under the spelling a search shows, or any synonym of a vocabulary row.
    ['depends-on', 'depends-on'],
    ['uses', 'utilizes'],
  ])('invalidates a fact stored as %s when asked for as %s', async (stored, asked) => {
    const dbPath = newStore();
    await asStoredBefore(dbPath, stored);
    const res = await kgIngest({
      nodes: [],
      invalidate: [fact(asked)],
      originRef: 'run:new',
      dbPath,
    });
    expect(res.closuresRefused).toBeUndefined();
    expect(res.superseded).toHaveLength(1);
  });
});
