/**
 * #909: searches leave a trace — per-entry access counts, and per-surface
 * search counters with the zero-hit count and the method that ran.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SQLiteBackend } from './sqlite-backend.js';
import { SqlJsBackend } from './sqljs-backend.js';
import { createDefaultEntry } from './types.js';

const BACKENDS = [
  {
    name: 'SQLiteBackend (better-sqlite3)',
    create: () => new SQLiteBackend({ databasePath: ':memory:', walMode: false, verbose: false }),
  },
  {
    name: 'SqlJsBackend (sql.js WASM)',
    create: () => new SqlJsBackend({ databasePath: ':memory:', verbose: false }),
  },
];

describe.each(BACKENDS)('usage records: $name', ({ create }) => {
  let backend: ReturnType<typeof create>;

  beforeEach(async () => {
    backend = create();
    await backend.initialize();
  });

  afterEach(async () => {
    await backend.shutdown();
  });

  async function seed(key: string) {
    const entry = createDefaultEntry({ key, content: `${key} content`, namespace: 'n' });
    entry.updatedAt = 1_000;
    entry.lastAccessedAt = 1_000;
    await backend.store(entry);
    return entry.id;
  }

  it('counts an access without revising the entry', async () => {
    const id = await seed('a');
    const other = await seed('b');

    expect(backend.recordAccess([id, 'no-such-entry'], 5_000)).toBe(1);
    expect(backend.recordAccess([id], 6_000)).toBe(1);

    const entry = await backend.get(id);
    expect(entry).toMatchObject({
      accessCount: 2,
      lastAccessedAt: 6_000,
      updatedAt: 1_000,
      version: 1,
    });
    expect((await backend.get(other))?.accessCount).toBe(0);
  });

  it('counts a repeated id once per call', async () => {
    const id = await seed('a');
    expect(backend.recordAccess([id, id], 5_000)).toBe(1);
    expect((await backend.get(id))?.accessCount).toBe(1);
  });

  it('reports no usage on a store nobody searched', () => {
    expect(backend.searchUsage()).toEqual({ counters: [], accessedEntries: 0 });
  });

  it('adds up searches and zero-hit searches per surface and method', async () => {
    const id = await seed('a');
    backend.recordAccess([id]);
    backend.recordSearch('knowledge_search', 'semantic', false);
    backend.recordSearch('knowledge_search', 'semantic', true);
    backend.recordSearch('doc_search', 'keyword', false);

    expect(backend.searchUsage()).toEqual({
      counters: [
        { surface: 'doc_search', method: 'keyword', searches: 1, zeroHits: 0 },
        { surface: 'knowledge_search', method: 'semantic', searches: 2, zeroHits: 1 },
      ],
      accessedEntries: 1,
    });
    // Counters are not memory entries.
    expect(await backend.count()).toBe(1);
  });
});
