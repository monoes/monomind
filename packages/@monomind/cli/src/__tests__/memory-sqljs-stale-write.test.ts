// On the sql.js fallback a process writes its own in-memory copy of the file and
// refuses to flush it over another process's writes. That refusal used to be
// swallowed: the store reported success and the entry was lost.

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('@monoes/memory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@monoes/memory')>();
  return {
    ...actual,
    // As on a machine where better-sqlite3 cannot be loaded.
    SQLiteBackend: class {
      async initialize() {
        throw Object.assign(new Error('no native sqlite'), { code: 'MEMORY_NATIVE_UNAVAILABLE' });
      }
    },
  };
});

import { bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import { tempStoreDir } from './temp-store.js';

const PRIOR_NO_EMBEDDINGS = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
const STORE = tempStoreDir('sqljs-stale-');

afterAll(async () => {
  await shutdownBridge();
  rmSync(STORE, { recursive: true, force: true });
  if (PRIOR_NO_EMBEDDINGS === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = PRIOR_NO_EMBEDDINGS;
});

describe('sql.js store over a file another writer changed', () => {
  it('reports the failure instead of success', async () => {
    const store = (key: string) =>
      bridgeStoreEntry({ key, value: `value of ${key}`, dbPath: STORE });
    expect((await store('first'))?.success).toBe(true);

    const { SqlJsBackend, createDefaultEntry } = await import('@monoes/memory');
    const other = new SqlJsBackend({ databasePath: join(STORE, 'memory.db') });
    await other.initialize();
    await other.store(createDefaultEntry({ key: 'theirs', content: 'another process' }));
    await other.shutdown();

    const lost = await store('second');
    expect(lost?.success).toBe(false);
    expect(lost?.error).toMatch(/changed on disk/);
  });
});
