/**
 * #897: vectors carry the model and dimension that produced them, coverage is
 * countable, and rows without a vector can be listed and filled in later.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SQLiteBackend } from './sqlite-backend.js';
import { SqlJsBackend } from './sqljs-backend.js';
import { createDefaultEntry } from './types.js';

const BACKENDS = [
  {
    name: 'SQLiteBackend',
    create: (databasePath: string) => new SQLiteBackend({ databasePath, verbose: false }),
  },
  {
    name: 'SqlJsBackend',
    create: (databasePath: string) => new SqlJsBackend({ databasePath, verbose: false }),
  },
];

type Driver = {
  all(sql: string): Array<Record<string, unknown>>;
  exec(sql: string): void;
};

for (const { name, create } of BACKENDS) {
  describe(`vector storage — ${name}`, () => {
    let dir: string;
    let backend: SQLiteBackend | SqlJsBackend;
    const driver = () => (backend as unknown as { driver: Driver }).driver;
    const columns = () =>
      driver()
        .all('PRAGMA table_info(memory_embeddings)')
        .map((c) => String(c.name));
    const vectors = () =>
      driver().all('SELECT entry_id, model, dimensions FROM memory_embeddings ORDER BY entry_id');

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), 'mm-vectors-'));
      backend = create(join(dir, 'memory.db'));
      await backend.initialize();
    });
    afterEach(async () => {
      await backend.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    async function store(id: string, withVector: boolean, namespace = 'ns', key = id) {
      const entry = createDefaultEntry({ key, content: `text of ${id}`, namespace });
      entry.id = id;
      if (withVector) {
        entry.embedding = new Float32Array([1, 0, 0]);
        entry.embeddingModel = 'model-a';
      }
      await backend.store(entry);
      return entry;
    }

    it('changes no schema until a vector is written, then records model and dimension', async () => {
      expect(columns()).toEqual(['entry_id', 'embedding']);
      await store('a', true);
      expect(columns()).toEqual(['entry_id', 'embedding', 'model', 'dimensions']);
      expect(vectors()).toEqual([{ entry_id: 'a', model: 'model-a', dimensions: 3 }]);
    });

    it('keeps the model with a vector that survives a re-store without one', async () => {
      const entry = await store('a', true);
      await backend.store({ ...entry, embedding: undefined, embeddingModel: undefined });
      expect(vectors()).toEqual([{ entry_id: 'a', model: 'model-a', dimensions: 3 }]);
    });

    it('accepts rows an older release writes without the new columns', async () => {
      await store('a', true);
      await store('b', false);
      driver().exec(
        "INSERT OR REPLACE INTO memory_embeddings (entry_id, embedding) VALUES ('b', x'0000803f')",
      );
      expect(await backend.embeddingCoverage('ns')).toEqual({
        total: 2,
        embedded: 2,
        otherModel: 0,
      });
    });

    it('counts coverage, ignoring superseded document chunks', async () => {
      await store('a', true, 'knowledge:s', 'doc:live:0');
      await store('b', false, 'knowledge:s', 'doc:live:1');
      await store('c', false, 'knowledge:s', 'doc:dead:0');
      expect(await backend.embeddingCoverage('knowledge:s', ['live'])).toEqual({
        total: 2,
        embedded: 1,
        otherModel: 0,
      });
      const missing = await backend.listUnembedded({
        namespace: 'knowledge:s',
        liveDocHashes: ['live'],
        limit: 10,
      });
      expect(missing.map((m) => m.id)).toEqual(['b']);
    });

    it('pages through rows without a vector and fills them in', async () => {
      for (const id of ['a', 'b', 'c']) await store(id, false);
      await store('d', true);
      const first = await backend.listUnembedded({ namespace: 'ns', limit: 2 });
      expect(first.map((m) => m.id)).toEqual(['a', 'b']);
      const rest = await backend.listUnembedded({ namespace: 'ns', limit: 2, afterId: 'b' });
      expect(rest.map((m) => m.id)).toEqual(['c']);

      const [a] = first;
      expect(
        await backend.setEmbedding(a.id, new Float32Array([0, 1]), 'model-b', a.updatedAt),
      ).toBe(true);
      expect(await backend.embeddingCoverage('ns')).toEqual({
        total: 4,
        embedded: 2,
        otherModel: 0,
      });
      expect(vectors()[0]).toEqual({ entry_id: 'a', model: 'model-b', dimensions: 2 });
    });

    it('refuses a vector for text that changed, or an entry that is gone', async () => {
      const entry = await store('a', false);
      const [row] = await backend.listUnembedded({ namespace: 'ns', limit: 1 });
      await backend.store({ ...entry, content: 'new text', updatedAt: row.updatedAt + 1 });
      const vector = new Float32Array([1]);
      expect(await backend.setEmbedding('a', vector, 'm', row.updatedAt)).toBe(false);
      expect(await backend.setEmbedding('missing', vector, 'm', row.updatedAt)).toBe(false);
      expect(await backend.embeddingCoverage('ns')).toEqual({
        total: 1,
        embedded: 0,
        otherModel: 0,
      });
    });
  });
}
