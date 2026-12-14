import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, type MonographDb, openDb } from '../../src/storage/db.js';
import { insertEdge, insertEdges } from '../../src/storage/edge-store.js';
import { insertNodes } from '../../src/storage/node-store.js';
import type { MonographEdge } from '../../src/types.js';

/**
 * insertEdges skips INSERT OR REPLACE for rows that do not conflict: with
 * foreign keys on, SQLite runs that statement several times slower than a
 * plain insert (#881). A row whose id is taken must still replace the stored
 * one exactly as INSERT OR REPLACE does, row order included.
 */

let dir: string;
let dbs: MonographDb[];

const open = (name: string): MonographDb => {
  const db = openDb(join(dir, `${name}.db`));
  insertNodes(
    db,
    ['a', 'b', 'c'].map((id) => ({ id, label: 'Function', name: id, isExported: false })),
  );
  dbs.push(db);
  return db;
};

const edge = (id: string, sourceId: string, targetId: string, score = 1): MonographEdge => ({
  id,
  sourceId,
  targetId,
  relation: 'CALLS',
  confidence: 'EXTRACTED',
  confidenceScore: score,
  evidence: score === 1 ? undefined : [{ file: 'x.ts', line: score } as never],
});

/** What INSERT OR REPLACE row by row stores for the same edges. */
function replaceEach(db: MonographDb, edges: MonographEdge[]): void {
  const stmt = db.prepare(`INSERT OR REPLACE INTO edges
    (id, source_id, target_id, relation, confidence, confidence_score, reason, evidence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const e of edges) {
    stmt.run(
      e.id,
      e.sourceId,
      e.targetId,
      e.relation,
      e.confidence,
      e.confidenceScore,
      e.reason ?? null,
      e.evidence != null ? JSON.stringify(e.evidence) : null,
    );
  }
}

const rows = (db: MonographDb) => db.prepare('SELECT rowid, * FROM edges ORDER BY rowid').all();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'monograph-edge-insert-'));
  dbs = [];
});

afterEach(() => {
  for (const db of dbs) closeDb(db);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe('insertEdges', () => {
  it('stores what INSERT OR REPLACE stores, repeated ids and row order included', () => {
    const first = [edge('e1', 'a', 'b'), edge('e2', 'b', 'c'), edge('e1', 'a', 'c', 2)];
    const second = [edge('e3', 'c', 'a'), edge('e2', 'c', 'b', 3), edge('e4', 'a', 'a')];
    const ours = open('ours');
    insertEdges(ours, first);
    insertEdges(ours, second);
    insertEdge(ours, edge('e3', 'b', 'b', 4));
    const reference = open('reference');
    replaceEach(reference, [...first, ...second, edge('e3', 'b', 'b', 4)]);
    expect(rows(ours)).toEqual(rows(reference));
    expect(rows(ours)).toHaveLength(4);
  });

  it('still rejects an edge to a node that does not exist', () => {
    const db = open('fk');
    expect(() => insertEdges(db, [edge('e1', 'a', 'missing')])).toThrow(/FOREIGN KEY/);
    expect(() => insertEdges(db, [edge('e1', 'a', 'b'), edge('e1', 'a', 'missing')])).toThrow(
      /FOREIGN KEY/,
    );
    expect(rows(db)).toEqual([]);
  });
});
