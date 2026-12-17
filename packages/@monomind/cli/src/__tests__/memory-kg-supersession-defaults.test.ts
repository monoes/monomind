/**
 * Known single-valued relations (#905): a relation whose subject can only have
 * one current value ("version", "primary_database", ...) is settled without the
 * caller declaring it. Everything else stays multi-valued, and nothing is ever
 * deleted: the closed fact keeps its row and a rollback reopens it.
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { type KgEdgeInput, kgIngest, kgRollback, kgSearch } from '../memory/memory-kg.js';
import { isDefaultSingleRelation } from '../memory/memory-kg-relations.js';
import { tempStoreDir } from './temp-store.js';

const PRIOR_NO_EMBEDDINGS = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';

const ROOT = tempStoreDir('kg-supersede-defaults-');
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

async function fact(
  relation: string,
  target: string,
  origin: string,
  extra: Partial<KgEdgeInput> = {},
  method?: 'asserted' | 'heuristic',
) {
  const res = await kgIngest({
    nodes: [],
    edges: [{ source: 'Billing', relation, target, ...extra }],
    originRef: origin,
    dbPath: store,
    ...(method ? { method } : {}),
  });
  expect(res.success).toBe(true);
  return res;
}

const targets = async (includeHistory = false) => {
  const res = await kgSearch({ query: 'Billing', dbPath: store, includeHistory });
  expect(res.success).toBe(true);
  return res.triplets.map((t) => t.target).sort();
};

describe('known single-valued relations', () => {
  it('lists a few unambiguous relations, under any spelling, and not "uses"', () => {
    for (const r of ['primary_database', 'primaryDatabase', 'Default Branch', 'version', 'status'])
      expect(isDefaultSingleRelation(r), r).toBe(true);
    for (const r of ['uses', 'depends_on', 'owns', 'primary_key', 'mentioned_with', 'versions'])
      expect(isDefaultSingleRelation(r), r).toBe(false);
  });

  it('closes the old value without a declaration, keeps it, and rollback reopens it', async () => {
    await fact('primary_database', 'MySQL', 'o:old');
    const res = await fact('primary_database', 'PostgreSQL', 'o:new');
    expect(res.superseded).toHaveLength(1);
    expect(await targets()).toEqual(['PostgreSQL']);
    expect(await targets(true)).toEqual(['MySQL', 'PostgreSQL']);

    await kgRollback({ originRef: 'o:new', dbPath: store });
    expect(await targets()).toEqual(['MySQL']);
  });

  it('lets a caller opt out with singleValued: false', async () => {
    await fact('primary_database', 'MySQL', 'o:a', { singleValued: false });
    await fact('primary_database', 'PostgreSQL', 'o:b', { singleValued: false });
    expect(await targets()).toEqual(['MySQL', 'PostgreSQL']);
  });

  it('never closes a value for an inferred claim', async () => {
    await fact('version', '1.0', 'o:a');
    await fact('version', '2.0', 'run:x', {}, 'heuristic');
    expect(await targets()).toContain('1.0');
  });

  it('leaves an unlisted relation multi-valued: the issue example needs supersedes', async () => {
    await fact('uses', 'MySQL', 'o:a');
    await fact('uses', 'PostgreSQL', 'o:b');
    expect(await targets()).toEqual(['MySQL', 'PostgreSQL']);

    const ref = { source: 'Billing', relation: 'uses', target: 'MySQL' };
    await fact('uses', 'PostgreSQL', 'o:c', { supersedes: [ref] });
    expect(await targets()).toEqual(['PostgreSQL']);
    expect(await targets(true)).toEqual(['MySQL', 'PostgreSQL']);
  });
});
