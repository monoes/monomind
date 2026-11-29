/**
 * #895: one ranking from vector and keyword results, an absolute keyword score,
 * and surface fusion that cannot push documents off the page.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bridgeSearchEntries, bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import {
  fuseHits,
  pageWithExactKey,
  searchFloors,
  type VectorHit,
} from '../memory/memory-bridge-fusion.js';
import {
  type KeywordMatches,
  keywordMatches,
  queryTerms,
} from '../memory/memory-bridge-keyword.js';
import { kgIngest, kgSearch } from '../memory/memory-kg.js';
import { fuseSurfaces, routeQuery, surfacesFor } from '../memory/query-router.js';

const vectorHit = (key: string, cosine: number): VectorHit => ({
  id: key,
  key,
  content: key,
  cosine,
  score: cosine,
  namespace: 'knowledge:t',
  provenance: `semantic:${cosine}`,
  tags: [],
});

const keywordSet = (coverage: Record<string, number>): KeywordMatches => ({
  candidates: Object.keys(coverage).map((key) => ({
    id: key,
    key,
    content: key,
    namespace: 'knowledge:t',
    tags: [],
    lastUsed: 0,
  })),
  coverage: (id) => coverage[id] ?? 0,
  engine: 'fts5',
});

const fuse = (vector: VectorHit[], keyword: KeywordMatches | null, namespace = 'knowledge:t') =>
  fuseHits(vector, keyword, searchFloors(namespace), (c) => c);

describe('query terms', () => {
  it('keeps distinct content words and drops stop words', () => {
    expect(queryTerms('what is our Parental-leave policy, the policy?')).toEqual([
      'parental',
      'leave',
      'policy',
    ]);
    expect(queryTerms('what is it')).toEqual([]);
  });
});

describe('fusion', () => {
  it('ranks an embedded hit above an unembedded one with the same coverage', () => {
    const hits = fuse([vectorHit('embedded', 0.75)], keywordSet({ stub: 1, embedded: 1 }));
    expect(hits.map((h) => [h.key, h.method])).toEqual([
      ['embedded', 'hybrid'],
      ['stub', 'keyword'],
    ]);
  });

  it('ranks a well-covered unembedded hit above a barely similar embedded one', () => {
    const hits = fuse([vectorHit('vague', 0.56)], keywordSet({ exact: 1 }));
    expect(hits.map((h) => h.key)).toEqual(['exact', 'vague']);
  });

  it('drops a document hit with no shared word under the unsupported floor', () => {
    const hits = fuse([vectorHit('unrelated', 0.47), vectorHit('paraphrase', 0.6)], null);
    expect(hits.map((h) => h.key)).toEqual(['paraphrase']);
  });

  it('keeps that hit when it shares enough of the query, or outside documents', () => {
    expect(fuse([vectorHit('a', 0.47)], keywordSet({ a: 0.5 }))).toHaveLength(1);
    expect(fuse([vectorHit('a', 0.47)], null, 'patterns')).toHaveLength(1);
  });

  it('applies a caller threshold to both methods', () => {
    const floors = searchFloors('knowledge:t', 0.4);
    const hits = fuseHits(
      [vectorHit('v', 0.41)],
      keywordSet({ weak: 0.35, ok: 0.45 }),
      floors,
      (c) => c,
    );
    expect(hits.map((h) => h.key).sort()).toEqual(['ok', 'v']);
  });

  it('gives an exact-key hit one slot when ranking left it out', () => {
    const hits = fuse(
      [vectorHit('first', 0.9), vectorHit('second', 0.8)],
      keywordSet({ 'refresh-token': 0.4 }),
    );
    const page = pageWithExactKey(hits, hits, 'Refresh token', 2);
    expect(page.map((h) => h.key)).toEqual(['first', 'refresh-token']);
    expect(pageWithExactKey(hits, hits, 'something else', 2)).toEqual(hits.slice(0, 2));
  });
});

describe('keyword search over a real store', () => {
  const NS = 'fusion-keyword';
  const store = mkdtempSync(join(process.cwd(), '.tmp-fusion-'));
  const prior = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;

  const search = async (query: string, namespace = NS) =>
    (await bridgeSearchEntries({ query, namespace, dbPath: store }))?.results ?? [];

  beforeAll(async () => {
    process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
    await shutdownBridge();
    const entries = {
      authentication: 'Authentication uses short-lived tokens.',
      orders: 'What the endpoint returns is a list of orders for our clients.',
      rollback: 'The rollback procedure is owned by the platform team.',
    };
    for (const [key, value] of Object.entries(entries))
      await bridgeStoreEntry({ key, value, namespace: NS, dbPath: store, upsert: true });
  }, 60_000);

  afterAll(async () => {
    await shutdownBridge();
    rmSync(store, { recursive: true, force: true });
    if (prior === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = prior;
  });

  it('returns nothing for a question that shares only stop words', async () => {
    expect(await search('what is our parental leave policy')).toEqual([]);
  });

  it('matches whole words, not substrings', async () => {
    expect(await search('auth')).toEqual([]);
    expect((await search('tokens')).map((r) => r.key)).toEqual(['authentication']);
  });

  it('scores the best hit by how much of the query it covers', async () => {
    const [full] = await search('rollback procedure platform team');
    expect(full.score).toBeCloseTo(1, 10);
    expect(full.method).toBe('keyword');
    const [partial] = await search('rollback procedure kubernetes');
    expect(partial.score).toBeGreaterThan(0.3);
    expect(partial.score).toBeLessThan(0.8);
  });

  it.each([undefined, { org: 'acme' }])(
    'seeds a graph search from named entities in a small store, scope %o (#913)',
    async (scope) => {
      const type = 'component';
      await kgIngest({
        nodes: [
          { name: 'AlphaService', type, description: 'The alpha orchestration service' },
          { name: 'BetaStore', type, description: 'The beta persistence store' },
        ],
        edges: [
          {
            source: 'AlphaService',
            sourceType: type,
            relation: 'uses',
            target: 'BetaStore',
            targetType: type,
            description: 'AlphaService persists run state into BetaStore',
          },
        ],
        originRef: 'fusion-913',
        dbPath: store,
        scope,
      });
      const found = await kgSearch({
        query: 'how does AlphaService relate to BetaStore?',
        dbPath: store,
        scope,
      });
      expect(found.method).toBe('keyword');
      expect(found.triplets.map((t) => [t.source, t.relation, t.target])).toEqual([
        ['AlphaService', 'uses', 'BetaStore'],
      ]);
    },
  );

  it('covers a term the same way when the store has no FTS5', async () => {
    const backend = {
      query: async () => [
        { id: '1', key: 'rotation', content: 'tokens rotated weekly', namespace: NS },
        { id: '2', key: 'other', content: 'nothing relevant', namespace: NS },
      ],
    };
    const found = await keywordMatches(backend, 'token rotates', { pool: 5, alsoScore: [] });
    expect(found?.candidates.map((c) => c.id)).toEqual(['1']);
    expect(found?.coverage('1')).toBeCloseTo(1, 10);
    expect(found?.coverage('2')).toBe(0);
  });
});

describe('surfaces', () => {
  it('always searches documents, also on a confident route elsewhere', () => {
    expect(surfacesFor(routeQuery('decision about LanceDB removal'))).toEqual(['chunks', 'memory']);
    expect(surfacesFor(routeQuery('how does ingest depend on chunking'))).toEqual(['chunks', 'kg']);
  });

  const items = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}` }));

  it('caps the other surfaces at half a page that documents can fill', () => {
    const route = routeQuery('how does ingest depend on chunking');
    const fused = fuseSurfaces(
      [
        { surface: 'chunks', items: items('doc', 5) },
        { surface: 'kg', items: items('triplet', 6) },
        { surface: 'kg', items: items('entity', 6) },
      ],
      route,
      6,
    );
    expect(fused).toHaveLength(6);
    expect(fused.filter((r) => r.id.startsWith('doc'))).toHaveLength(3);
    // The routed surface is weighted, so it leads.
    expect(fused[0].id).toBe('triplet0');
  });

  it('lets them use the slots documents cannot fill', () => {
    const route = routeQuery('how does ingest depend on chunking');
    const fused = fuseSurfaces(
      [
        { surface: 'chunks', items: items('doc', 1) },
        { surface: 'kg', items: items('triplet', 6) },
      ],
      route,
      6,
    );
    expect(fused).toHaveLength(6);
    expect(fused.some((r) => r.id === 'doc0')).toBe(true);
  });
});
