/**
 * #881: writes that leave a node's searchable text alone (community, churn,
 * importance, an unchanged upsert) must not rewrite the trigram index, lookups
 * by file and label must use a file-path index, and databases made by earlier
 * versions must get both.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, type MonographDb, openDb } from '../../src/storage/db.js';
import { insertNodes } from '../../src/storage/node-store.js';
import type { MonographNode } from '../../src/types.js';

/** The trigger every database made before #881 has. */
const OLD_UPDATE_TRIGGER = `
CREATE TRIGGER nodes_fts_update AFTER UPDATE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, id, name, norm_label, file_path, label)
  VALUES ('delete', old.rowid, old.id, old.name, old.norm_label, old.file_path, old.label);
  INSERT INTO nodes_fts(rowid, id, name, norm_label, file_path, label)
  VALUES (new.rowid, new.id, new.name, new.norm_label, new.file_path, new.label);
END`;

let dir: string;
let dbPath: string;
let db: MonographDb;

const nodes: MonographNode[] = Array.from({ length: 200 }, (_, i) => ({
  id: `n${i}`,
  label: i % 10 === 0 ? 'File' : 'Function',
  name: `handlerNumber${i}`,
  normLabel: `handlernumber${i}`,
  filePath: `src/module${Math.floor(i / 10)}.ts`,
  isExported: true,
}));

/** Every byte of the trigram index: any write to it changes this. */
const ftsIndex = (): string =>
  JSON.stringify(db.prepare('SELECT id, hex(block) AS block FROM nodes_fts_data').all());

const matches = (term: string): string[] =>
  (
    db.prepare('SELECT id FROM nodes_fts WHERE nodes_fts MATCH ? ORDER BY id').all(term) as {
      id: string;
    }[]
  ).map((r) => r.id);

/** Throws when the index no longer matches the nodes table. */
const checkIndex = (): void => {
  db.exec("INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)");
};

const plan = (sql: string): string =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
    .map((r) => r.detail)
    .join(' | ');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mg-fts-writes-'));
  dbPath = join(dir, 'monograph.db');
  db = openDb(dbPath);
  insertNodes(db, nodes);
});

afterEach(() => {
  if (db.open) closeDb(db);
  rmSync(dir, { recursive: true, force: true });
});

describe('the trigram index', () => {
  it('is left alone by writes to columns it does not index', () => {
    const before = ftsIndex();

    db.exec('UPDATE nodes SET community_id = 3');
    db.exec(`UPDATE nodes SET properties = '{"churnScore":1}', end_line = 9`);
    insertNodes(db, nodes);

    expect(ftsIndex()).toBe(before);
    checkIndex();
  });

  it.each([
    ['name', 'renamedThing'],
    ['norm_label', 'renamedthing'],
    ['file_path', 'src/renamedThing.ts'],
  ])('follows a change of %s', (column, value) => {
    db.prepare(`UPDATE nodes SET ${column} = ? WHERE id = 'n7'`).run(value);

    expect(matches('renamedThing')).toEqual(['n7']);
    checkIndex();
  });

  it('follows an upsert that renames a node, and one that clears its path', () => {
    insertNodes(db, [{ ...nodes[7], name: 'upsertedThing', filePath: undefined }]);

    expect(matches('upsertedThing')).toEqual(['n7']);
    expect(matches('"module0.ts"')).not.toContain('n7');
    checkIndex();
  });
});

describe('lookups by file and label', () => {
  it.each([
    "UPDATE nodes SET properties = '{}' WHERE file_path = 'a' AND label = 'File'",
    "SELECT id FROM nodes WHERE file_path = 'a' AND label = 'Section'",
  ])('use the file path index: %s', (sql) => {
    expect(plan(sql)).toMatch(/USING (COVERING )?INDEX idx_nodes_file_label \(file_path=\? AND label=\?\)/);
  });

  it('use the same index for a file path alone', () => {
    expect(plan("SELECT * FROM nodes WHERE file_path = 'a'")).toContain(
      'idx_nodes_file_label (file_path=?)',
    );
  });
});

describe('a database made by an earlier version', () => {
  /** Puts the schema back to what version 1 created, and closes it. */
  function downgrade(): void {
    db.exec('DROP TRIGGER nodes_fts_update');
    db.exec(OLD_UPDATE_TRIGGER);
    db.exec('DROP INDEX IF EXISTS idx_nodes_file_label');
    db.exec('CREATE INDEX idx_nodes_file ON nodes(file_path)');
    db.exec('DELETE FROM schema_version WHERE version > 1');
    closeDb(db);
  }

  const indexes = (): string[] =>
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'nodes'")
        .all() as { name: string }[]
    ).map((r) => r.name);

  it('gets the new trigger and index when it is opened, keeping its rows', () => {
    downgrade();

    db = openDb(dbPath);
    const before = ftsIndex();
    db.exec('UPDATE nodes SET community_id = 3');

    expect(ftsIndex()).toBe(before);
    expect(indexes()).toContain('idx_nodes_file_label');
    expect(indexes()).not.toContain('idx_nodes_file');
    expect(matches('handlerNumber199')).toEqual(['n199']);
    checkIndex();
  });

  it('still opens while another process writes, and is migrated on a later open', () => {
    downgrade();
    const writer = new Database(dbPath);
    writer.exec('BEGIN IMMEDIATE');
    try {
      db = openDb(dbPath);
      expect(db.prepare('SELECT COUNT(*) AS n FROM nodes').get()).toEqual({ n: 200 });
      expect(indexes()).toContain('idx_nodes_file');
      expect(db.pragma('busy_timeout', { simple: true })).toBe(10000);
      closeDb(db);
    } finally {
      writer.exec('ROLLBACK');
      writer.close();
    }

    db = openDb(dbPath);
    expect(indexes()).toContain('idx_nodes_file_label');
  }, 60000);
});
