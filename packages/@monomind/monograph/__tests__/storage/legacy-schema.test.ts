/**
 * #881 follow-up: the redundant `idx_edges_target` (a prefix of
 * `idx_edges_target_relation`), the `embeddings` table and the `nodes.embedding`
 * column are gone from new databases, and an existing database loses them in
 * one migration (schema version 4) that keeps every row it has.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, type MonographDb, openDb } from '../../src/storage/db.js';
import { insertEdges } from '../../src/storage/edge-store.js';
import { insertNodes } from '../../src/storage/node-store.js';
import type { MonographNode } from '../../src/types.js';

let dir: string;
let dbPath: string;
let db: MonographDb;

const nodes: MonographNode[] = Array.from({ length: 50 }, (_, i) => ({
  id: `n${i}`,
  label: 'Function',
  name: `handlerNumber${i}`,
  normLabel: `handlernumber${i}`,
  filePath: `src/module${Math.floor(i / 10)}.ts`,
  isExported: true,
}));

const names = (type: 'index' | 'table'): string[] =>
  db.prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name').pluck().all(type) as string[];
const nodeColumns = (): string[] =>
  (db.pragma('table_info(nodes)') as { name: string }[]).map((c) => c.name);
const version = (): unknown => db.prepare('SELECT MAX(version) FROM schema_version').pluck().get();

/** Puts the schema back to what a database made before this change has, and closes it. */
function downgrade(): void {
  db.exec('CREATE INDEX idx_edges_target ON edges(target_id)');
  db.exec('ALTER TABLE nodes ADD COLUMN embedding TEXT');
  db.exec('CREATE TABLE embeddings (node_id TEXT PRIMARY KEY, vector BLOB NOT NULL)');
  db.exec("INSERT INTO embeddings VALUES ('n1', x'0102')");
  db.exec("UPDATE nodes SET embedding = '[0.1,0.2]' WHERE id = 'n1'");
  db.exec('DELETE FROM schema_version WHERE version > 3');
  closeDb(db);
}

const plan = (sql: string): string =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
    .map((r) => r.detail)
    .join(' | ');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mg-legacy-schema-'));
  dbPath = join(dir, 'monograph.db');
  db = openDb(dbPath);
  insertNodes(db, nodes);
  insertEdges(
    db,
    nodes.slice(1).map((n, i) => ({
      id: `e${i}`,
      sourceId: n.id,
      targetId: 'n0',
      relation: 'CALLS',
      confidence: 'EXTRACTED',
      confidenceScore: 1,
    })),
  );
});

afterEach(() => {
  if (db.open) closeDb(db);
  rmSync(dir, { recursive: true, force: true });
});

describe('a new database', () => {
  it('has no idx_edges_target, no embeddings table and no nodes.embedding column', () => {
    expect(names('index')).not.toContain('idx_edges_target');
    expect(names('table')).not.toContain('embeddings');
    expect(nodeColumns()).not.toContain('embedding');
  });

  it('still answers a target lookup from the (target_id, relation) index', () => {
    expect(names('index')).toContain('idx_edges_target_relation');
    expect(plan("SELECT source_id FROM edges WHERE target_id = 'n0'")).toContain(
      'idx_edges_target_relation (target_id=?)',
    );
    expect(plan("SELECT source_id FROM edges WHERE target_id = 'n0' AND relation = 'CALLS'")).toContain(
      'idx_edges_target_relation (target_id=? AND relation=?)',
    );
  });

  it('is at schema version 4', () => {
    expect(version()).toBe(4);
  });
});

describe('a database made before the change', () => {
  it('loses the index, the table and the column when it is opened, keeping its rows', () => {
    downgrade();

    db = openDb(dbPath);

    expect(names('index')).not.toContain('idx_edges_target');
    expect(names('table')).not.toContain('embeddings');
    expect(nodeColumns()).not.toContain('embedding');
    expect(version()).toBe(4);
    expect(db.prepare('SELECT COUNT(*) FROM nodes').pluck().get()).toBe(50);
    expect(db.prepare('SELECT COUNT(*) FROM edges').pluck().get()).toBe(49);
    expect(db.prepare('SELECT name FROM nodes WHERE id = ?').pluck().get('n1')).toBe(
      'handlerNumber1',
    );
  });

  it('keeps the trigram index in step with the nodes table', () => {
    downgrade();

    db = openDb(dbPath);

    db.exec("INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)");
    expect(
      db.prepare("SELECT id FROM nodes_fts WHERE nodes_fts MATCH 'handlerNumber49'").pluck().all(),
    ).toEqual(['n49']);
    db.exec("UPDATE nodes SET name = 'renamedAfterMigration' WHERE id = 'n7'");
    expect(
      db.prepare("SELECT id FROM nodes_fts WHERE nodes_fts MATCH 'renamedAfterMigration'").pluck().all(),
    ).toEqual(['n7']);
  });

  it('is migrated once: a second open changes nothing', () => {
    downgrade();
    db = openDb(dbPath);
    closeDb(db);

    db = openDb(dbPath);

    expect(version()).toBe(4);
    expect(names('index')).not.toContain('idx_edges_target');
  });

  it('migrates a database that has only some of the three', () => {
    db.exec('CREATE INDEX idx_edges_target ON edges(target_id)');
    db.exec('DELETE FROM schema_version WHERE version > 3');
    closeDb(db);

    db = openDb(dbPath);

    expect(names('index')).not.toContain('idx_edges_target');
    expect(version()).toBe(4);
  });

  it('still opens while another process writes, and is migrated on a later open', () => {
    downgrade();
    const writer = new Database(dbPath);
    writer.exec('BEGIN IMMEDIATE');
    try {
      db = openDb(dbPath);
      expect(db.prepare('SELECT COUNT(*) FROM nodes').pluck().get()).toBe(50);
      expect(names('table')).toContain('embeddings');
      expect(version()).toBe(3);
      closeDb(db);
    } finally {
      writer.exec('ROLLBACK');
      writer.close();
    }

    db = openDb(dbPath);
    expect(names('table')).not.toContain('embeddings');
    expect(version()).toBe(4);
  }, 60000);
});
