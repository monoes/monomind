// How brief orders its entry points for a question (#890): the search ranking
// fused with a rank of which candidates the other candidates call.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Embedder } from '../../embeddings/store.js';
import { getMonographBrief } from '../../mcp-tools/brief.js';
import { calledByHits, rankByCallers } from '../../mcp-tools/brief-rank.js';
import * as fused from '../../search/fused-search.js';
import type { GraphSearchResult } from '../../search/hybrid-query.js';
import { closeDb, openDb } from '../../storage/db.js';
import { insertEdge } from '../../storage/edge-store.js';
import { insertNode } from '../../storage/node-store.js';

let dir: string;
let db: ReturnType<typeof openDb>;

const hit = (id: string, relevance = 1): GraphSearchResult => ({
  id,
  name: id,
  normLabel: id,
  filePath: `src/${id}.ts`,
  label: 'Function',
  relevance,
  startLine: 1,
  endLine: 1,
  matchStrategy: 'fts',
});

const node = (id: string): void => {
  insertNode(db, {
    id,
    label: 'Function',
    name: id,
    normLabel: id.toLowerCase(),
    filePath: `src/${id}.ts`,
    isExported: true,
  });
};

const calls = (sourceId: string, targetId: string, confidence = 'EXTRACTED'): void => {
  insertEdge(db, {
    id: `${sourceId}>${targetId}`,
    sourceId,
    targetId,
    relation: 'CALLS',
    confidence: confidence as 'EXTRACTED',
    confidenceScore: 1,
  });
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'brief-rank-'));
  db = openDb(join(dir, 'monograph.db'));
  for (const id of ['first', 'second', 'shared', 'guessed', 'quiet', 'hub']) node(id);
  calls('first', 'shared');
  calls('second', 'shared');
  calls('first', 'guessed', 'AMBIGUOUS');
  calls('second', 'quiet');
  calls('second', 'hub');
  for (let i = 0; i < 90; i++) {
    node(`outside${i}`);
    calls(`outside${i}`, 'hub');
  }
});

afterEach(() => vi.restoreAllMocks());

afterAll(() => {
  closeDb(db);
  rmSync(dir, { recursive: true, force: true });
});

const ids = (hits: GraphSearchResult[]) => hits.map((h) => h.id);

describe('calledByHits', () => {
  it('ranks the hits other hits call, a call from a better hit counting for more', () => {
    const ranked = calledByHits(db, [hit('first'), hit('second'), hit('quiet'), hit('shared')]);
    expect(ids(ranked)).toEqual(['shared', 'quiet']);
  });

  it('ignores guessed calls', () => {
    expect(calledByHits(db, [hit('first'), hit('quiet'), hit('guessed')])).toEqual([]);
  });

  it('gives a function called from everywhere less than one called little', () => {
    const ranked = calledByHits(db, [hit('second'), hit('hub'), hit('quiet')]);
    expect(ids(ranked)).toEqual(['quiet', 'hub']);
  });
});

describe('rankByCallers', () => {
  it('moves a function the other candidates call up, for a question', () => {
    const ranked = rankByCallers(db, 'how is it shared', [
      hit('first'),
      hit('second'),
      hit('shared'),
    ]);
    expect(ids(ranked)).toEqual(['shared', 'first', 'second']);
    for (const r of ranked) {
      expect(r.relevance).toBeGreaterThan(0);
      expect(r.relevance).toBeLessThanOrEqual(1);
    }
  });

  // The search's order weighs far more than the calls.
  it('does not carry a called function more than a few places up', () => {
    const hits = [hit('first'), ...Array.from({ length: 8 }, (_, i) => hit(`outside${i}`))];
    const ranked = ids(rankByCallers(db, 'how is it shared', [...hits, hit('shared')]));
    expect(ranked.indexOf('shared')).toBeGreaterThan(3);
    expect(ranked.indexOf('shared')).toBeLessThan(9);
  });

  it('keeps the search ranking and scores of a single-name query', () => {
    const hits = [hit('first', 0.9), hit('second', 0.8), hit('shared', 0.7)];
    expect(rankByCallers(db, 'shared', hits)).toEqual(hits);
  });

  it('keeps the search ranking and scores when no candidate calls another', () => {
    const hits = [hit('shared', 0.9), hit('quiet', 0.8)];
    expect(rankByCallers(db, 'a quiet one', hits)).toEqual(hits);
  });
});

describe('getMonographBrief candidates', () => {
  it.each([
    [1, 15],
    [5, 15],
    [10, 15],
    [20, 20],
  ])('searches the code for at most max(%i, 15) hits', async (entryPoints, limit) => {
    const search = vi.spyOn(fused, 'searchGraphFused').mockResolvedValue([]);
    await getMonographBrief(db, 'a quiet one', { entryPoints });
    expect(search.mock.calls[0]?.[2]).toMatchObject({ limit, scope: 'code' });
  });

  it.each([
    ['keyword search', null, 'shared'],
    ['an embedder', {} as Embedder, 'first'],
  ])('ranks by calls with %s as measured', async (_, embedder, top) => {
    vi.spyOn(fused, 'searchGraphFused').mockImplementation(async (_db, _q, options) =>
      options?.scope === 'code' ? [hit('first'), hit('second'), hit('shared')] : [],
    );
    // A task that names a hit, so the answer is judged relevant.
    const brief = await getMonographBrief(db, 'how is it shared', { embedder });
    expect(brief.entryPoints[0]?.node.name).toBe(top);
  });
});
