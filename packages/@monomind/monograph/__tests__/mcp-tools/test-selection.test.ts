/** #889: affected tests are ranked and tiered, and come with a command. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMonographImpact } from '../../src/mcp-tools/impact.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

let repo: string;
let db: Database.Database;

function write(file: string, text: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
}

const test = (imports: string, body: string): string =>
  `${imports}\nexport function check() {\n  ${body}\n}\n`;

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-select-'));
  write('src/math.ts', 'export function add(a: number, b: number) {\n  return a + b;\n}\n');
  write(
    'src/calc.ts',
    "import { add } from './math.js';\nexport function total(xs: number[]) {\n  return add(xs[0]!, 1);\n}\n",
  );
  write(
    'src/app.ts',
    "import { total } from './calc.js';\nexport function runApp() {\n  return total([1]);\n}\n",
  );
  write('src/other.ts', 'export function other() {\n  return 0;\n}\n');
  write(
    'src/shapes.ts',
    'export class Shape {\n  draw() {\n    return 1;\n  }\n}\n' +
      'export class Square extends Shape {\n  draw() {\n    return 4;\n  }\n}\n' +
      'export function paint() {\n  const shape = new Shape();\n  return shape.draw();\n}\n',
  );
  // Calls the changed function itself.
  write('tests/zz.test.ts', test("import { add } from '../src/math.js';", 'return add(1, 2);'));
  // Reaches it through total.
  write('tests/app.test.ts', test("import { runApp } from '../src/app.js';", 'return runApp();'));
  // Imports the module and calls nothing in it.
  write(
    'tests/aa-import.test.ts',
    test("import * as math from '../src/math.js';", 'return typeof math;'),
  );
  // Reaches it through a helper, which is not itself a test to run.
  write(
    'tests/helpers.ts',
    "import { add } from '../src/math.js';\nexport function twice(n: number) {\n  return add(n, n);\n}\n",
  );
  write('tests/helper.test.ts', test("import { twice } from './helpers.js';", 'return twice(2);'));
  write('tests/other.test.ts', test("import { other } from '../src/other.js';", 'return other();'));
  write('tests/paint.test.ts', test("import { paint } from '../src/shapes.js';", 'return paint();'));
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
  db = openDb(join(repo, '.monomind', 'monograph.db'), { fileMustExist: true });
}, 120_000);

afterAll(() => {
  closeDb(db);
  rmSync(repo, { recursive: true, force: true });
});

const tiers = (name: string, filePath: string) => {
  const result = getMonographImpact(db, { name, filePath });
  return {
    result,
    tier: Object.fromEntries(result.rankedTests.map((t) => [t.filePath, t.tier])),
  };
};

describe('ranked, tiered test selection', () => {
  it('gives each selected test the closest way it reaches the change', () => {
    const { tier } = tiers('add', 'src/math.ts');
    expect(tier).toEqual({
      'tests/zz.test.ts': 'direct',
      'tests/helper.test.ts': 'transitive',
      'tests/app.test.ts': 'transitive',
      'tests/aa-import.test.ts': 'import',
    });
  });

  it('ranks by tier before path, nearer transitive tests first', () => {
    const { result } = tiers('add', 'src/math.ts');
    expect(result.rankedTests.map((t) => t.filePath)).toEqual([
      'tests/zz.test.ts',
      'tests/helper.test.ts',
      'tests/app.test.ts',
      'tests/aa-import.test.ts',
    ]);
    expect(result.affectedTests).toEqual(result.rankedTests.map((t) => t.filePath));
    expect(result.rankedTests.map((t) => t.score)).toEqual([0.95, 0.7, 0.7, 0.5]);
    expect(result.rankedTests[1]!.hops).toBe(2);
    expect(result.rankedTests[2]!.hops).toBe(3);
  });

  it('selects tests that call an overridden method when the override changes', () => {
    const square = db
      .prepare(
        `SELECT m.id FROM nodes m JOIN edges e ON e.target_id = m.id AND e.relation = 'CONTAINS'
         JOIN nodes c ON c.id = e.source_id WHERE m.name = 'draw' AND c.name = 'Square'`,
      )
      .get() as { id: string };
    const result = getMonographImpact(db, { name: 'draw', nodeId: square.id });
    expect(result.rankedTests.map((t) => t.filePath)).toContain('tests/paint.test.ts');
  });

  it('puts the test named after the changed file first within a tier', () => {
    const { result } = tiers('total', 'src/calc.ts');
    expect(result.rankedTests.map((t) => t.filePath)).not.toContain('tests/other.test.ts');
    expect(result.rankedTests[0]!.filePath).toBe('tests/app.test.ts');
  });
});
