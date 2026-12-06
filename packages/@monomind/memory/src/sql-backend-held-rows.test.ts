/**
 * #899: brute-force vector search scores rows kept in memory between searches,
 * and keyword coverage looks up full-text rowids kept the same way. Every
 * write that changes what a search would find must be seen by the next one,
 * and a deadline stops both part-way without stalling them for good.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { heldVectorBytes, setHeldVectorLimit } from './sql-backend-held-rows.js';
import { SQLiteBackend } from './sqlite-backend.js';
import { SqlJsBackend } from './sqljs-backend.js';
import { createDefaultEntry, type MemoryEntry } from './types.js';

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
const QUERY = vec(0);

function row(key: string, angle: number, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  const entry = createDefaultEntry({ key, content: `text of ${key}`, namespace: NS });
  entry.embedding = vec(angle);
  return Object.assign(entry, extra);
}

for (const { name, create } of BACKENDS) {
  describe(`rows held between searches — ${name}`, () => {
    let dir: string;
    let backend: SQLiteBackend | SqlJsBackend;

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), 'mm-held-'));
      backend = create(join(dir, 'memory.db'));
      await backend.initialize();
    });
    afterEach(async () => {
      await backend.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    const keys = async (options: Record<string, unknown> = {}) =>
      (
        await backend.search(QUERY, {
          k: 5,
          filters: { type: 'exact', namespace: NS },
          ...options,
        })
      ).map((r) => r.entry.key);

    it('sees a stored, a deleted and a re-embedded row on the next search', async () => {
      await backend.bulkInsert([row('a', 0.4), row('b', 0.8)]);
      expect(await keys()).toEqual(['a', 'b']);

      const c = row('c', 0.1);
      await backend.store(c);
      expect(await keys()).toEqual(['c', 'a', 'b']);

      await backend.store({ ...c, embedding: vec(1.2), updatedAt: c.updatedAt + 1 });
      expect(await keys()).toEqual(['a', 'b', 'c']);

      await backend.delete(c.id);
      expect(await keys()).toEqual(['a', 'b']);
    });

    it('drops a deleted entry whose rowid a new, older entry took (#899)', async () => {
      // The deleted row has the largest rowid and neither row the latest
      // update: counts, largest rowids and latest update all stay as they were.
      const now = Date.now();
      const kept = row('kept', 0.8, { updatedAt: now });
      const gone = row('doc:removed:0', 0.1, { updatedAt: now - 10, content: 'removed text' });
      await backend.bulkInsert([kept, gone]);
      expect(await keys()).toEqual(['doc:removed:0', 'kept']);

      await backend.delete(gone.id);
      const late = row('late', 0.4, { updatedAt: now - 20 });
      late.id = gone.id;
      await backend.bulkInsert([late]);
      const found = await backend.search(QUERY, {
        k: 5,
        filters: { type: 'exact', namespace: NS },
      });
      expect(found.map((r) => [r.entry.key, r.entry.content])).toEqual([
        ['late', 'text of late'],
        ['kept', 'text of kept'],
      ]);
      expect(found[0].score).toBeCloseTo(Math.cos(0.4), 6);
    });

    it('sees an entry moved to another namespace', async () => {
      const a = row('a', 0.4);
      await backend.bulkInsert([a, row('b', 0.8)]);
      expect(await keys()).toEqual(['a', 'b']);
      await backend.store({ ...a, namespace: 'elsewhere', updatedAt: a.updatedAt + 1 });
      expect(await keys()).toEqual(['b']);
    });

    it('leaves out an expired entry without any write', async () => {
      await backend.bulkInsert([row('a', 0.4), row('soon', 0.1, { expiresAt: Date.now() + 150 })]);
      expect(await keys()).toEqual(['soon', 'a']);
      await new Promise((r) => setTimeout(r, 200));
      expect(await keys()).toEqual(['a']);
    });

    it('keeps superseded document versions out', async () => {
      await backend.bulkInsert([row('doc:old:0', 0.1), row('doc:new:0', 0.4), row('note', 0.8)]);
      expect(
        await keys({ filters: { type: 'exact', namespace: NS, liveDocHashes: ['new'] } }),
      ).toEqual(['doc:new:0', 'note']);
      expect(await keys()).toEqual(['doc:old:0', 'doc:new:0', 'note']);
    });

    it('stops at the deadline with what it scored, and the next search carries on', async () => {
      // The best row is read last.
      await backend.bulkInsert([
        ...Array.from({ length: 600 }, (_, i) => row(`r${i}`, 1 + i / 1000)),
        row('best', 0),
      ]);
      const seen: boolean[] = [];
      let found = -1;
      for (let call = 0; call < 200 && found < 0; call++) {
        let stopped = false;
        const got = await keys({ deadline: Date.now() - 1, onDeadline: () => (stopped = true) });
        seen.push(stopped);
        if (got[0] === 'best') found = call;
      }
      expect(seen.every(Boolean)).toBe(true);
      expect(found).toBeGreaterThan(0);

      let stopped = false;
      const all = await keys({ deadline: Date.now() + 10_000, onDeadline: () => (stopped = true) });
      expect(stopped).toBe(false);
      expect(all).toEqual(['best', 'r0', 'r1', 'r2', 'r3']);
    });

    it('finishes a read the deadline cut short without waiting for a search', async () => {
      await backend.bulkInsert(Array.from({ length: 3000 }, (_, i) => row(`r${i}`, i / 3000)));
      let stopped = false;
      await keys({ deadline: Date.now() - 1, onDeadline: () => (stopped = true) });
      expect(stopped).toBe(true);
      await new Promise((r) => setTimeout(r, 500));
      const driver = (backend as unknown as { driver: { iterate: (sql: string) => unknown } })
        .driver;
      const iterate = vi.spyOn(driver, 'iterate');
      expect(await keys({ deadline: Date.now() + 10_000 })).toEqual(['r0', 'r1', 'r2', 'r3', 'r4']);
      expect(iterate).not.toHaveBeenCalled();
    });

    it('past the byte limit keeps what fits and reads the rest every search', async () => {
      // 4 dimensions: 16 bytes a row. Room for 10 of 300.
      setHeldVectorLimit(16 * 10);
      try {
        await backend.bulkInsert(Array.from({ length: 300 }, (_, i) => row(`r${i}`, 1 - i / 300)));
        const best = ['r299', 'r298', 'r297', 'r296', 'r295'];
        expect(await keys()).toEqual(best);
        expect(heldVectorBytes()).toBeLessThanOrEqual(16 * 10);
        expect(heldVectorBytes()).toBeGreaterThan(0);

        const driver = (backend as unknown as { driver: { iterate: (sql: string) => unknown } })
          .driver;
        const iterate = vi.spyOn(driver, 'iterate');
        expect(await keys()).toEqual(best);
        expect(iterate).toHaveBeenCalledTimes(1);
        expect(heldVectorBytes()).toBeLessThanOrEqual(16 * 10);

        let stopped = false;
        const cut = await keys({ deadline: Date.now() - 1, onDeadline: () => (stopped = true) });
        expect(stopped).toBe(true);
        expect(cut).not.toEqual(best);
      } finally {
        setHeldVectorLimit();
      }
    });

    it('under the byte limit reads nothing more once every row is held', async () => {
      setHeldVectorLimit(16 * 400);
      try {
        await backend.bulkInsert(Array.from({ length: 300 }, (_, i) => row(`r${i}`, 1 - i / 300)));
        await keys();
        const driver = (backend as unknown as { driver: { iterate: (sql: string) => unknown } })
          .driver;
        const iterate = vi.spyOn(driver, 'iterate');
        expect(await keys()).toEqual(['r299', 'r298', 'r297', 'r296', 'r295']);
        expect(iterate).not.toHaveBeenCalled();
        expect(heldVectorBytes()).toBeLessThanOrEqual(16 * 400);
      } finally {
        setHeldVectorLimit();
      }
    });

    it('lets go of the held vectors when the backend shuts down', async () => {
      await backend.bulkInsert([row('a', 0.4)]);
      await keys();
      expect(heldVectorBytes()).toBeGreaterThan(0);
      await backend.shutdown();
      expect(heldVectorBytes()).toBe(0);
      await backend.initialize();
    });

    it('finds the terms of an entry whose text changed', async () => {
      const a = createDefaultEntry({ key: 'a', content: 'alpha words', namespace: NS });
      const b = createDefaultEntry({ key: 'b', content: 'other words', namespace: NS });
      await backend.bulkInsert([a, b]);
      const first = await backend.termMatches(['alpha'], [a.id]);
      if (first === null) return; // no FTS5 in this build
      expect(first.terms[0].ids).toEqual([a.id]);

      await backend.store({ ...a, content: 'beta words', updatedAt: a.updatedAt + 1 });
      const after = await backend.termMatches(['alpha', 'beta'], [a.id]);
      expect(after?.terms.map((t) => t.ids)).toEqual([[], [a.id]]);
    });

    it('reports a term lookup the deadline cut short', async () => {
      const entries = Array.from({ length: 600 }, (_, i) =>
        createDefaultEntry({ key: `k${i}`, content: 'gamma', namespace: NS }),
      );
      await backend.bulkInsert(entries);
      const last = entries[entries.length - 1].id;
      let stopped = false;
      const cut = await backend.termMatches(['gamma'], [last], {
        deadline: Date.now() - 1,
        onDeadline: () => (stopped = true),
      });
      if (cut === null) return; // no FTS5 in this build
      expect(stopped).toBe(true);
      expect(cut.terms[0].ids).toEqual([]);

      const full = await backend.termMatches(['gamma'], [last]);
      expect(full?.terms[0]).toEqual({ count: 600, ids: [last] });
    });
  });
}

describe('rows held between searches — another connection', () => {
  it('sees a row another connection stored', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-held-'));
    const path = join(dir, 'memory.db');
    const reader = new SQLiteBackend({ databasePath: path, verbose: false });
    const writer = new SQLiteBackend({ databasePath: path, verbose: false });
    try {
      await reader.initialize();
      await writer.initialize();
      await writer.store(row('a', 0.4));
      const search = async () =>
        (await reader.search(QUERY, { k: 5, filters: { type: 'exact', namespace: NS } })).map(
          (r) => r.entry.key,
        );
      expect(await search()).toEqual(['a']);
      await writer.store(row('b', 0.1));
      expect(await search()).toEqual(['b', 'a']);
    } finally {
      await reader.shutdown();
      await writer.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
