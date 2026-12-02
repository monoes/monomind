/**
 * monograph_query's one-hop expansion (#890): which relations reach a neighbor,
 * in which direction, how much it inherits, and that asking for neighbors does
 * not change what the search itself finds.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, insertEdge, insertNode, openDb } from '@monoes/monograph';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { expandWithNeighbors, HUB_DEGREE, type SeedNode } from '../mcp-tools/monograph/shared.js';

const searches: Array<number | undefined> = [];
vi.mock('@monoes/monograph', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@monoes/monograph')>();
  const searchGraphFused: typeof actual.searchGraphFused = (db, query, options) => {
    searches.push(options?.limit);
    return actual.searchGraphFused(db, query, options);
  };
  return { ...actual, searchGraphFused };
});

let root: string;
let db: ReturnType<typeof openDb>;

const node = (id: string, label = 'Function'): void => {
  insertNode(db, {
    id,
    label,
    name: id,
    normLabel: id.toLowerCase(),
    filePath: `src/${id}.ts`,
    startLine: 1,
    isExported: true,
    language: 'typescript',
  } as never);
};

const edge = (sourceId: string, targetId: string, relation: string, confidence = 'EXTRACTED') => {
  insertEdge(db, {
    id: `${sourceId}-${relation}-${targetId}`,
    sourceId,
    targetId,
    relation,
    confidence,
    confidenceScore: 1,
  } as never);
};

const seed = (id: string, score = 1): SeedNode => ({
  id,
  name: id,
  label: 'Function',
  filePath: `src/${id}.ts`,
  startLine: 1,
  score,
});

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mg-expansion-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  db = openDb(join(root, '.monomind', 'monograph.db'));
  for (const id of ['seedFn', 'callerFn', 'calleeFn', 'guessedCaller', 'typeUser', 'imported'])
    node(id);
  node('OwnerClass', 'Class');
  edge('callerFn', 'seedFn', 'CALLS');
  edge('seedFn', 'calleeFn', 'CALLS');
  edge('OwnerClass', 'seedFn', 'CONTAINS');
  edge('guessedCaller', 'seedFn', 'CALLS', 'AMBIGUOUS');
  edge('typeUser', 'seedFn', 'REFERENCES');
  edge('seedFn', 'imported', 'IMPORTS');

  // Two callers of one seed; one of them also calls far more than a hub may.
  for (const id of ['hubSeed', 'quietCaller', 'hubCaller']) node(id);
  edge('quietCaller', 'hubSeed', 'CALLS');
  edge('hubCaller', 'hubSeed', 'CALLS');
  for (let i = 0; i < HUB_DEGREE * 4; i++) {
    node(`other${i}`);
    edge('hubCaller', `other${i}`, 'CALLS');
  }
});

afterAll(() => {
  closeDb(db);
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});

const support = (seeds: SeedNode[], damping = 0.5) =>
  expandWithNeighbors(db, seeds, damping, 50).filter((n) => n.isSupportingContext);

describe('typed, direction-aware neighbor expansion', () => {
  it('ranks callers over the container, and both over callees', () => {
    const found = support([seed('seedFn')]);
    expect(found.map((n) => n.id)).toEqual(['callerFn', 'OwnerClass', 'calleeFn']);
    expect(found.map((n) => n.score)).toEqual([
      expect.closeTo(0.5),
      expect.closeTo(0.4),
      expect.closeTo(0.1),
    ]);
  });

  it('follows containment from a member to its container, not downwards', () => {
    expect(support([seed('OwnerClass')])).toEqual([]);
  });

  it('does not expand guessed calls, type references or imports', () => {
    const ids = support([seed('seedFn')]).map((n) => n.id);
    for (const id of ['guessedCaller', 'typeUser', 'imported']) expect(ids).not.toContain(id);
  });

  it('gives a hub less than a neighbor with few edges', () => {
    const [first, second] = support([seed('hubSeed')]);
    expect(first?.id).toBe('quietCaller');
    expect(second?.id).toBe('hubCaller');
    expect(second!.score).toBeLessThan(first!.score);
    expect(second!.score).toBeGreaterThan(0);
  });

  it('inherits nothing at damping 0', () => {
    expect(support([seed('seedFn')], 0).every((n) => n.score === 0)).toBe(true);
  });

  // The search pins an exact name first, whatever it scores.
  it('keeps the direct hits in the order the search ranked them', () => {
    const out = expandWithNeighbors(db, [seed('imported', 0.2), seed('seedFn', 0.9)], 0.5, 3);
    expect(out.filter((n) => !n.isSupportingContext).map((n) => n.id)).toEqual([
      'imported',
      'seedFn',
    ]);
    expect(out.filter((n) => n.isSupportingContext).map((n) => n.id)).toEqual(['callerFn']);
  });
});

describe('monograph_query with expansion', () => {
  it('searches for `limit` results with and without neighbors', async () => {
    vi.stubEnv('MONOMIND_CWD', root);
    vi.stubEnv('MONOGRAPH_EMBED', '0');
    const { monographQueryTool } = await import('../mcp-tools/monograph/query-tools.js');
    searches.length = 0;
    await monographQueryTool.handler({ query: 'seedFn', limit: 7 });
    await monographQueryTool.handler({ query: 'seedFn', limit: 7, expandNeighbors: false });
    expect(searches).toEqual([7, 7]);
  });
});
