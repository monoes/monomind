/**
 * A rebuild leaves no two edges with the same source, target and relation (the
 * "no duplicate edges" line of the #869 keep list). A barrel that re-exports a
 * function and also lists it in an object it exports was given a file ->
 * function REFERENCES edge by two phases, one per ID scheme.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

const FILES: Record<string, string> = {
  'src/singleton.ts': `export function consolidate(): void {}
export function stats(): number { return 1; }
`,
  'src/barrel.ts': `export { consolidate, stats } from './singleton.js';

import { consolidate, stats } from './singleton.js';

export default { consolidate, stats };
`,
};

let root: string;
let db: Database.Database;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-dup-edges-'));
  for (const [path, source] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  await buildAsync(root, { codeOnly: true });
  db = openDb(join(root, '.monomind', 'monograph.db'));
});

afterAll(() => {
  closeDb(db);
  rmSync(root, { recursive: true, force: true });
});

describe('duplicate edges after a build', () => {
  it('has one edge per source, target and relation', () => {
    const doubled = db
      .prepare(
        `SELECT s.name AS source, t.name AS target, e.relation, COUNT(*) AS n
           FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
          GROUP BY e.source_id, e.target_id, e.relation HAVING COUNT(*) > 1`,
      )
      .all();
    expect(doubled).toEqual([]);
  });

  it('keeps the barrel linked to what it passes on', () => {
    const linked = db
      .prepare(
        `SELECT t.name FROM edges e JOIN nodes s ON s.id = e.source_id
           JOIN nodes t ON t.id = e.target_id
          WHERE e.relation = 'REFERENCES' AND s.label = 'File' AND s.file_path = 'src/barrel.ts'
          ORDER BY t.name`,
      )
      .all();
    expect(linked).toEqual([{ name: 'consolidate' }, { name: 'stats' }]);
  });
});
