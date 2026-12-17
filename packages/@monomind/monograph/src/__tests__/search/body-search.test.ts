import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildAsync, buildIncrementalAsync } from '../../pipeline/orchestrator.js';
import { bodiesByOwner, type OwnerSpan } from '../../search/body-chunks.js';
import { searchGraph } from '../../search/hybrid-query.js';
import { indexTerms, queryBodyTerms } from '../../search/identifier-terms.js';
import { closeDb, openDb } from '../../storage/db.js';

describe('identifier-aware terms', () => {
  it('keeps the whole identifier and its sub-tokens', () => {
    expect(indexTerms('getMonographImpact(db)')).toBe('getmonographimpact get monograph impact db');
    expect(indexTerms('MAX_HTTPServer_retries')).toBe(
      'maxhttpserverretries max http server retries',
    );
  });

  it('drops syntax keywords, numbers, single letters and long blobs', () => {
    const blob = 'a'.repeat(60);
    expect(indexTerms(`const x = await this.load(42, "${blob}") // the loader`)).toBe(
      'load loader',
    );
  });

  it('gives the same terms for a name seen before, also after many other names (#881)', () => {
    const body = 'const total = getMonographImpact(db) + the_loader';
    const first = indexTerms(body);
    expect(indexTerms(body)).toBe(first);
    // More distinct names than the per-name cache keeps.
    for (let i = 0; i < 120_000; i++) indexTerms(`name${i}Part`);
    expect(indexTerms(body)).toBe(first);
    expect(first).toBe('total getmonographimpact get monograph impact db theloader the loader');
  });

  it('splits a query the same way', () => {
    expect(queryBodyTerms('where is pickRoleForTask used')).toEqual(
      expect.arrayContaining(['pickrolefortask', 'pick', 'role', 'task']),
    );
    expect(queryBodyTerms('how do the')).toEqual([]);
  });
});

describe('body chunks', () => {
  const source = [
    "import { a } from './a.js';", // 1
    'const LIMIT = 3;', // 2
    '/** Adds up. */', // 3
    'export function total(rows) {', // 4
    '  const subtotal = rows.length;', // 5
    '  return subtotal;', // 6
    '}', // 7
    'class Box {', // 8
    '  size = 1;', // 9
    '  open() {', // 10
    '    return this.lid;', // 11
    '  }', // 12
    '}', // 13
    'start(LIMIT);', // 14
  ];
  const spans: OwnerSpan[] = [
    { id: 'limit', label: 'Variable', name: 'LIMIT', startLine: 2, endLine: 2 },
    { id: 'total', label: 'Function', name: 'total', startLine: 4, endLine: 7 },
    { id: 'subtotal', label: 'Variable', name: 'subtotal', startLine: 5, endLine: 5 },
    { id: 'box', label: 'Class', name: 'Box', startLine: 8, endLine: 13 },
    { id: 'open', label: 'Method', name: 'open', startLine: 10, endLine: 12 },
  ];
  const text = (id: string): string =>
    bodiesByOwner(source, spans, 'file')
      .filter((c) => c.nodeId === id)
      .map((c) => c.text)
      .join('\n');

  it('gives a function its whole body, locals and leading comment included', () => {
    expect(text('total')).toContain('Adds up');
    expect(text('total')).toContain('subtotal = rows.length');
    expect(text('subtotal')).toBe('');
  });

  it('gives methods their own lines and a class the rest', () => {
    expect(text('open')).toContain('this.lid');
    expect(text('box')).toContain('size = 1');
    expect(text('box')).not.toContain('this.lid');
  });

  it('gives top-level lines to the file, without imports', () => {
    expect(text('file')).toContain('start(LIMIT)');
    expect(text('file')).not.toContain('import');
    expect(text('file')).not.toContain('subtotal');
  });

  it('drops every line of a multi-line import or re-export', () => {
    const lines = [
      'import {',
      '  first,',
      '  second,',
      "} from './a.js';",
      "export * from './b.js';",
      'run();',
    ];
    expect(bodiesByOwner(lines, [], 'file').map((c) => c.text)).toEqual(['run();']);
  });

  it('splits a long body into windows that lose no line', () => {
    const lines = ['function big() {', ...Array.from({ length: 200 }, (_, i) => `  v${i}();`), '}'];
    const chunks = bodiesByOwner(
      lines,
      [{ id: 'big', label: 'Function', name: 'big', startLine: 1, endLine: lines.length }],
      null,
    );
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.text).join('\n')).toBe(lines.join('\n'));
  });
});

describe('search over function bodies', () => {
  let dir: string;
  let db: Database.Database;
  const names = (q: string): string[] => searchGraph(db, q, { limit: 5 }).map((r) => r.name);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mg-body-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(
      join(dir, 'src', 'ledger.ts'),
      [
        'export function reconcile(rows: { overdraftPenalty: number }[]) {',
        '  let sum = 0;',
        '  for (const row of rows) sum += row.overdraftPenalty; // charge the customer twice',
        '  return sum;',
        '}',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'src', 'switches.ts'),
      [
        'let overdraft = true;',
        'export function reconcileLater() {',
        '  return overdraft;',
        '}',
        '',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'src', 'notes.txt'), 'the customer was charged twice\n');
    expect((await buildAsync(dir)).status).toBe('built');
    db = new Database(join(dir, '.monomind', 'monograph.db'));
  }, 120_000);

  afterAll(() => {
    db?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('indexes the bodies of code files only', () => {
    const files = db
      .prepare(
        'SELECT DISTINCT n.file_path FROM node_bodies b JOIN nodes n ON n.id = b.node_id ORDER BY 1',
      )
      .pluck()
      .all();
    expect(files).toEqual(['src/ledger.ts', 'src/switches.ts']);
  });

  it('finds a function by words only its body holds', () => {
    expect(names('where is the customer charged twice')[0]).toBe('reconcile');
  });

  it('finds it by the parts of an identifier used in the body', () => {
    expect(names('apply the overdraft penalty')[0]).toBe('reconcile');
  });

  it('ranks a private module variable below the code that does the work', () => {
    const found = names('overdraft penalty');
    expect(found.indexOf('reconcile')).toBeLessThan(
      found.indexOf('overdraft') === -1 ? found.length : found.indexOf('overdraft'),
    );
  });

  // Definitions have no body to match: code that does would push them down.
  it('leaves questions about agents and skills to names and summaries', () => {
    expect(names('which agent applies the overdraft penalty')).not.toContain('reconcile');
  });

  it('still puts an exact name first', () => {
    expect(names('reconcile')[0]).toBe('reconcile');
    expect(names('overdraft')[0]).toBe('overdraft');
  });

  it('keeps answering on an index built before bodies were indexed', () => {
    db.exec('DROP TABLE node_bodies_fts');
    expect(names('apply the overdraft penalty').length).toBeGreaterThan(0);
  });
});

describe('the body index across rebuilds and schema versions', () => {
  let dir: string;
  let db: Database.Database;
  const dbPath = (): string => join(dir, '.monomind', 'monograph.db');
  const file = (): string => join(dir, 'src', 'ledger.ts');
  const write = (comment: string): void =>
    writeFileSync(
      file(),
      `export function reconcile(rows: number[]) {\n  // ${comment}\n  return rows;\n}\n`,
    );
  const finds = (query: string): boolean =>
    searchGraph(db, query, { limit: 5 }).some((r) => r.name === 'reconcile');
  const tables = (): unknown[] =>
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE name IN ('node_bodies', 'node_bodies_fts') ORDER BY 1",
      )
      .pluck()
      .all();
  const version = (): unknown =>
    db.prepare('SELECT MAX(version) FROM schema_version').pluck().get();
  /** Every byte of the body index and its node map. */
  const stored = (): string =>
    JSON.stringify([
      db.prepare('SELECT id, hex(block) AS block FROM node_bodies_fts_data').all(),
      db.prepare('SELECT * FROM node_bodies').all(),
    ]);
  const removeBodyTables = (): void => {
    db.exec('DROP TABLE node_bodies_fts');
    db.exec('DROP TABLE node_bodies');
  };
  /** Puts the schema back to what version `to` had, and closes the database. */
  const downgrade = (to: number): void => {
    removeBodyTables();
    db.prepare('DELETE FROM schema_version WHERE version > ?').run(to);
    closeDb(db);
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mg-body-store-'));
    mkdirSync(join(dir, 'src'));
    write('charge the customer twice');
    await buildAsync(dir);
    db = openDb(dbPath());
  }, 120_000);

  afterEach(() => {
    if (db.open) closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds the tables to a database made before them, as schema version 3', () => {
    downgrade(2);
    db = openDb(dbPath());
    expect(tables()).toEqual(['node_bodies', 'node_bodies_fts']);
    // Version 3 ran, and so did the one after it.
    expect(version()).toBe(4);
  });

  it('records no later version while an earlier migration still waits for a writer', () => {
    downgrade(1);
    const writer = new Database(dbPath());
    writer.exec('BEGIN IMMEDIATE');
    try {
      db = openDb(dbPath());
      expect(version()).toBe(1);
      expect(finds('charge the customer twice')).toBe(false);
      closeDb(db);
    } finally {
      writer.exec('ROLLBACK');
      writer.close();
    }
    db = openDb(dbPath());
    expect(version()).toBe(4);
  }, 60_000);

  it('is written afresh by every rebuild, leaving nothing of the previous one', async () => {
    const first = stored();
    await buildAsync(dir);
    await buildAsync(dir);
    expect(stored()).toBe(first);

    write('refund the supplier once');
    await buildIncrementalAsync(dir, [file()]);

    expect(finds('refund the supplier once')).toBe(true);
    expect(finds('charge the customer twice')).toBe(false);
  }, 120_000);

  it('is created by a build when the migration has not run', async () => {
    removeBodyTables();
    await buildAsync(dir);
    expect(finds('charge the customer twice')).toBe(true);
  }, 120_000);
});
