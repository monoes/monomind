/**
 * What the import tier holds: tests that import the change, a file calling it,
 * or a re-export of either. What only a longer import chain or a type
 * reference leads to is kept, ranked last, as distant.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMonographImpact } from '../../src/mcp-tools/impact.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

const importing = (from: string) =>
  `import * as module from '${from}';\nexport function check() {\n  return typeof module;\n}\n`;
const calling = (from: string, name: string) =>
  `import { ${name} } from '${from}';\nexport function check() {\n  return ${name}();\n}\n`;

const FILES: Record<string, string> = {
  'src/math.ts': 'export function add() {\n  return 2;\n}\n',
  'src/index.ts': "export * from './math.js';\n",
  'src/calc.ts':
    "import { add } from './math.js';\nexport function total() {\n  return add();\n}\n",
  'src/app.ts':
    "import { total } from './calc.js';\nexport function runApp() {\n  return total();\n}\n",
  'src/menu.ts': "import { runApp } from './app.js';\nexport const menu = [runApp];\n",
  'tests/changed-import.test.ts': importing('../src/math.js'),
  'tests/barrel.test.ts': importing('../src/index.js'),
  'tests/caller-import.test.ts': importing('../src/calc.js'),
  'tests/second-hop.test.ts': importing('../src/app.js'),
  'tests/third-hop.test.ts': importing('../src/menu.js'),
  'src/options.ts': 'export interface Options {\n  size: number;\n}\n',
  'src/run.ts':
    "import type { Options } from './options.js';\n" +
    'export function run(options?: Options) {\n  return options?.size;\n}\n',
  'src/job.ts': "import { run } from './run.js';\nexport function job() {\n  return run();\n}\n",
  'tests/names-type.test.ts':
    "import type { Options } from '../src/options.js';\n" +
    'export function check(o: Options) {\n  return o.size;\n}\n',
  'tests/through-type.test.ts': calling('../src/job.js', 'job'),
  'tests/imports-type-user.test.ts': importing('../src/run.js'),
};

let repo: string;
let db: Database.Database;

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-distant-'));
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
  db = openDb(join(repo, '.monomind', 'monograph.db'), { fileMustExist: true });
}, 120_000);

afterAll(() => {
  closeDb(db);
  rmSync(repo, { recursive: true, force: true });
});

const tiers = (name: string, filePath: string) =>
  Object.fromEntries(
    getMonographImpact(db, { name, filePath, includeDistant: true }).rankedTests.map((t) => [t.filePath, t.tier]),
  );

describe('the import and distant tiers', () => {
  it('keeps as imports the tests of the file, its re-export and a direct caller', () => {
    expect(tiers('add', 'src/math.ts')).toEqual({
      'tests/changed-import.test.ts': 'import',
      'tests/barrel.test.ts': 'import',
      'tests/caller-import.test.ts': 'import',
      'tests/second-hop.test.ts': 'distant',
      'tests/third-hop.test.ts': 'distant',
    });
  });

  it('ranks the distant tests last', () => {
    const { rankedTests } = getMonographImpact(db, {
      name: 'add',
      filePath: 'src/math.ts',
      includeDistant: true,
    });
    expect(rankedTests.map((t) => t.tier)).toEqual([
      'import',
      'import',
      'import',
      'distant',
      'distant',
    ]);
    expect(rankedTests.at(-1)!.score).toBeLessThan(rankedTests[0]!.score);
  });

  it('reaches only the tests naming a type directly or importing it as more than distant', () => {
    expect(tiers('Options', 'src/options.ts')).toEqual({
      'tests/names-type.test.ts': 'direct',
      'tests/through-type.test.ts': 'distant',
      'tests/imports-type-user.test.ts': 'distant',
    });
  });
});
