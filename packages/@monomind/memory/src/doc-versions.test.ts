/**
 * #896: `liveDocHashes` keeps superseded document chunks out of the candidate
 * set inside the query itself, and the maintenance primitives behind `doc gc`
 * remove only what nothing can reach.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

const NS = 'knowledge:shared';
const vec = (a: number) => new Float32Array([Math.cos(a), Math.sin(a), 0, 0]);

for (const { name, create } of BACKENDS) {
  describe(`document versions — ${name}`, () => {
    let dir: string;
    let backend: SQLiteBackend | SqlJsBackend;

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), 'mm-docver-'));
      backend = create(join(dir, 'memory.db'));
      await backend.initialize();
    });
    afterEach(async () => {
      await backend.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    function row(key: string, angle: number, namespace = NS) {
      const entry = createDefaultEntry({ key, content: `rollback ${key}`, namespace });
      entry.embedding = vec(angle);
      entry.tags = [`src:/docs/${key.split(':')[1]}.md`];
      return entry;
    }
    const store = (key: string, angle: number) => backend.store(row(key, angle));

    /** 400 superseded rows, all closer to the query than the one live row. */
    async function seed() {
      // One transaction: 400 separate ones are slow on a busy disk.
      await backend.bulkInsert([
        ...Array.from({ length: 400 }, (_, i) => row(`doc:dead:${i}`, 0)),
        row('doc:live:0', 0.5),
        row('note:plain', 0.6),
      ]);
    }

    it('search satisfies the limit from live rows and non-document keys only', async () => {
      await seed();
      const results = await backend.search(vec(0), {
        k: 2,
        filters: { type: 'exact', namespace: NS, liveDocHashes: ['live'] },
      });
      expect(results.map((r) => r.entry.key)).toEqual(['doc:live:0', 'note:plain']);
    });

    it('an empty live list hides every document chunk', async () => {
      await seed();
      const results = await backend.search(vec(0), {
        k: 10,
        filters: { type: 'exact', namespace: NS, liveDocHashes: [] },
      });
      expect(results.map((r) => r.entry.key)).toEqual(['note:plain']);
    });

    it('query and keyword search apply the same filter', async () => {
      await seed();
      const listed = await backend.query({
        type: 'exact',
        namespace: NS,
        liveDocHashes: ['live'],
        limit: 10,
      });
      expect(listed.map((r) => r.key).sort()).toEqual(['doc:live:0', 'note:plain']);

      const hits = await backend.keywordSearch('rollback', {
        namespace: NS,
        limit: 2,
        liveDocHashes: ['live'],
      });
      // null where the driver has no FTS5 — the bridge then uses query().
      if (hits) expect(hits.map((h) => h.key).sort()).toEqual(['doc:live:0', 'note:plain']);
    });

    it('termMatches counts whole stemmed words and says which of the ids contain them', async () => {
      await store('doc:aaa:0', 0);
      await backend.store(createDefaultEntry({ key: 'other', content: 'owner', namespace: 'x' }));
      const wanted = (await backend.getByKey(NS, 'doc:aaa:0'))!;
      const found = await backend.termMatches(['rollbacks', 'roll', 'owner'], [wanted.id]);
      // null where the driver has no FTS5 — the bridge then scans the rows.
      if (found)
        expect(found).toEqual({
          total: 2,
          terms: [
            { count: 1, ids: [wanted.id] },
            { count: 0, ids: [] },
            { count: 1, ids: [] },
          ],
        });
    });

    it('keywordSearch with anyTerm returns rows that match only some of the tokens', async () => {
      await store('doc:aaa:0', 0);
      await backend.store(
        createDefaultEntry({ key: 'both', content: 'rollback owner', namespace: NS }),
      );
      const strict = await backend.keywordSearch('rollback owner', { namespace: NS });
      const any = await backend.keywordSearch('rollback owner', { namespace: NS, anyTerm: true });
      if (!strict || !any) return;
      expect(strict.map((h) => h.key)).toEqual(['both']);
      expect(any.map((h) => h.key).sort()).toEqual(['both', 'doc:aaa:0']);
    });

    it('keywordSearch returns each hit with its tags', async () => {
      await store('doc:aaa:0', 0);
      const hits = await backend.keywordSearch('rollback', { namespace: NS });
      // null where the driver has no FTS5 — query() returns whole entries.
      if (hits) expect(hits.map((h) => h.tags)).toEqual([['src:/docs/aaa.md']]);
    });

    it('listKeyGroups reports each version with its size, age and sources', async () => {
      await store('doc:aaa:0', 0);
      await store('doc:aaa:1', 0);
      await store('doc:bbb:0', 0);
      await store('note:ccc', 0);
      const groups = await backend.listKeyGroups(NS, 'doc:');
      expect(
        groups.map((g) => [g.group, g.rows, g.sources]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
      ).toEqual([
        ['aaa', 2, ['/docs/aaa.md']],
        ['bbb', 1, ['/docs/bbb.md']],
      ]);
      expect(groups.every((g) => g.newestUpdatedAt > 0)).toBe(true);
    });

    it('purgeOrphans counts on a dry run and removes only on apply', async () => {
      await store('doc:aaa:0', 0);
      const driver = (backend as unknown as { driver: { exec(sql: string): void } }).driver;
      driver.exec('PRAGMA foreign_keys = OFF');
      driver.exec("INSERT INTO memory_embeddings (entry_id, embedding) VALUES ('gone', x'00')");
      driver.exec("INSERT INTO memory_entry_tags (entry_id, tag) VALUES ('gone', 't')");
      const fts = backend.fts5Available ? 2 : 0;
      if (fts) {
        const live = await backend.getByKey(NS, 'doc:aaa:0');
        driver.exec(
          "INSERT INTO memory_entries_fts(entry_id, key, content) VALUES ('gone', 'k', 'c')",
        );
        driver.exec(
          `INSERT INTO memory_entries_fts(entry_id, key, content) VALUES ('${live!.id}', 'doc:aaa:0', 'stale dup')`,
        );
      }

      const found = { fts, embeddings: 1, tags: 1 };
      expect(await backend.purgeOrphans(false)).toEqual(found);
      expect(await backend.purgeOrphans(false)).toEqual(found);
      expect(await backend.purgeOrphans(true)).toEqual(found);
      expect(await backend.purgeOrphans(false)).toEqual({ fts: 0, embeddings: 0, tags: 0 });
      expect(await backend.getByKey(NS, 'doc:aaa:0')).not.toBeNull();
    });

    it('removes an ANN cache that is below the threshold and therefore unused', async () => {
      await store('doc:aaa:0', 0);
      const cache = join(dir, 'hnsw-index.json');
      writeFileSync(cache, '{"old":true}');
      expect(await backend.removeUnusedAnnCache(false)).toBe(12);
      expect(existsSync(cache)).toBe(true);
      expect(await backend.removeUnusedAnnCache(true)).toBe(12);
      expect(existsSync(cache)).toBe(false);
      expect(await backend.removeUnusedAnnCache(true)).toBe(0);
    });
  });
}

describe('document versions — ANN search path', () => {
  it('applies liveDocHashes when the graph index serves the search', async () => {
    const backend = new SQLiteBackend({ databasePath: ':memory:', walMode: false, verbose: false });
    await backend.initialize();
    const threshold = SQLiteBackend.ANN_THRESHOLD;
    Object.defineProperty(SQLiteBackend, 'ANN_THRESHOLD', { value: 1, configurable: true });
    try {
      for (let i = 0; i < 60; i++) {
        const entry = createDefaultEntry({ key: `doc:dead:${i}`, content: 'x', namespace: NS });
        entry.embedding = vec(i * 0.001);
        await backend.store(entry);
      }
      const live = createDefaultEntry({ key: 'doc:live:0', content: 'x', namespace: NS });
      live.embedding = vec(1);
      await backend.store(live);

      const results = await backend.search(vec(0), {
        k: 3,
        filters: { type: 'exact', liveDocHashes: ['live'] },
      });
      expect(results.map((r) => r.entry.key)).toEqual(['doc:live:0']);
    } finally {
      Object.defineProperty(SQLiteBackend, 'ANN_THRESHOLD', {
        value: threshold,
        configurable: true,
      });
      await backend.shutdown();
    }
  });
});
