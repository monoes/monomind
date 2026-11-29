/**
 * #909: now that `doctor --fix` builds the graph index, a build must never end
 * `ready` after the index refused an entry (a node past the adjacency cap, an
 * origin past its cap, a failed write): search would silently miss those edges,
 * and the sampled validation does not look at every node.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const refuse = vi.hoisted(() => ({ adjacency: false, origin: false }));

vi.mock('../memory/memory-kg-index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../memory/memory-kg-index.js')>();
  return {
    ...actual,
    addToAdj: async (...args: Parameters<typeof actual.addToAdj>) =>
      refuse.adjacency ? false : actual.addToAdj(...args),
    addToOriginIndex: async (...args: Parameters<typeof actual.addToOriginIndex>) =>
      refuse.origin ? false : actual.addToOriginIndex(...args),
  };
});

import { shutdownBridge } from '../memory/memory-bridge.js';
import { kgIndexStatus, kgIngest, kgRebuildIndex, kgSearch } from '../memory/memory-kg.js';

const ORIGINAL_CWD = process.cwd();
let root = '';

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mm-kg-refused-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  vi.stubEnv('MONOMIND_NO_LOCAL_EMBEDDINGS', '1');
  vi.stubEnv('MONOMIND_CWD', root);
  process.chdir(root);
  await kgIngest({
    nodes: ['Billing', 'Ledger'].map((name) => ({ name, type: 'service', description: name })),
    edges: [{ source: 'Billing', target: 'Ledger', relation: 'depends_on', description: 'x' }],
    originRef: 'seed',
  });
});

afterAll(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('index build with a refused entry', () => {
  it.each(['adjacency', 'origin'] as const)('fails on a refused %s entry', async (kind) => {
    refuse[kind] = true;
    const result = await kgRebuildIndex();
    refuse[kind] = false;

    expect(result.success).toBe(false);
    expect(result.error).toContain(`${kind} index refused`);
    expect(await kgIndexStatus()).toMatchObject({ state: 'failed', resumable: false });
    expect((await kgSearch({ query: 'Billing' })).triplets).toHaveLength(1);
  });

  it('builds once the entries are accepted', async () => {
    expect((await kgRebuildIndex()).success).toBe(true);
  });
});
