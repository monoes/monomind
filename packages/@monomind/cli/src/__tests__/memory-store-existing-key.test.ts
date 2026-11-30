// A store without `upsert` creates an entry; it never overwrites one. It used
// to replace the existing row (INSERT OR REPLACE) and drop its tags while
// reporting success. Callers that mean to overwrite say `upsert`.

import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import {
  bridgeBatchOperation,
  bridgeGetEntry,
  bridgeHierarchicalStore,
  bridgeStoreEntry,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import { tempStoreDir } from './temp-store.js';

const PRIOR_NO_EMBEDDINGS = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';

const STORE = tempStoreDir('existing-key-');
const NS = 'existing-key';

afterAll(async () => {
  await shutdownBridge();
  rmSync(STORE, { recursive: true, force: true });
  if (PRIOR_NO_EMBEDDINGS === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = PRIOR_NO_EMBEDDINGS;
});

const store = (key: string, value: string, extra: Record<string, unknown> = {}) =>
  bridgeStoreEntry({ key, value, namespace: NS, dbPath: STORE, ...extra });
const read = async (key: string) =>
  (await bridgeGetEntry({ key, namespace: NS, dbPath: STORE }))?.entry;
/** The MCP writers below take no dbPath: they write the default store. */
const readDefault = async (key: string, namespace: string) =>
  (await bridgeGetEntry({ key, namespace }))?.entry;

describe('store without upsert on an existing key', () => {
  it('fails with a clear error and leaves the value and tags alone', async () => {
    const first = await store('editor', 'vim', { tags: ['pref'] });
    const second = await store('editor', 'emacs');

    expect(second?.success).toBe(false);
    expect(second?.exists).toBe(true);
    expect(second?.id).toBe(first?.id);
    expect(second?.error).toMatch(/"editor" already exists.*--upsert/);
    expect(await read('editor')).toMatchObject({ content: 'vim', tags: ['pref'] });
  });

  it('overwrites when upsert says so', async () => {
    await store('shell', 'bash');
    expect((await store('shell', 'fish', { upsert: true }))?.success).toBe(true);
    expect((await read('shell'))?.content).toBe('fish');
  });

  it('lets exactly one of two concurrent stores create the key', async () => {
    const results = await Promise.all([store('race', 'one'), store('race', 'two')]);
    expect(results.filter((r) => r?.success)).toHaveLength(1);
    expect(results.filter((r) => r?.exists)).toHaveLength(1);
    const winner = results[0]?.success ? 'one' : 'two';
    expect((await read('race'))?.content).toBe(winner);
  });

  it('replaces an expired entry, which no longer exists', async () => {
    await store('temp', 'old', { ttl: -1 });
    const res = await store('temp', 'new');
    expect(res?.success).toBe(true);
    expect((await read('temp'))?.content).toBe('new');
  });
});

describe('MCP callers that overwrite by design', () => {
  it('memory_hierarchical-store updates its key', async () => {
    await bridgeHierarchicalStore({ key: 'hier-key', value: 'v1', tier: 'working' });
    const again = await bridgeHierarchicalStore({ key: 'hier-key', value: 'v2' });
    expect(again.success).toBe(true);
    expect((await readDefault('hier-key', 'tier_working'))?.content).toBe('v2');
  });

  it('memory_batch store updates its keys', async () => {
    const run = (value: string) =>
      bridgeBatchOperation({
        operation: 'store',
        entries: [{ key: 'batch-key', value, namespace: 'batch-ns' }],
      });
    await run('v1');
    expect(await run('v2')).toEqual({ success: true, processed: 1 });
    expect((await readDefault('batch-key', 'batch-ns'))?.content).toBe('v2');
  });
});
