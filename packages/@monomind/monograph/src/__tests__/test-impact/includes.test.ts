// A file of a test directory is a test to run only when the configured runner
// includes it.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMonographImpact } from '../../mcp-tools/impact.js';
import { buildAsync } from '../../pipeline/orchestrator.js';
import { closeDb, openDb } from '../../storage/db.js';
import { declaredIncludes } from '../../test-impact/includes.js';

const caller = (from: string, name: string) =>
  `import { work } from '${from}';\nexport function ${name}() { return work(); }\n`;

const FILES: Record<string, string> = {
  'vite-pkg/package.json': '{ "scripts": { "test": "vitest run" } }\n',
  'vite-pkg/vitest.config.ts':
    "import { defineConfig } from 'vitest/config';\n" +
    'export default defineConfig({\n  test: {\n' +
    '    // both places: *.test.ts only\n' +
    "    include: ['src/**/*.test.ts', '__tests__/**/*.test.ts'],\n" +
    "    coverage: { include: ['src/**/*.ts'] },\n  },\n});\n",
  'vite-pkg/src/work.ts': 'export function work() { return 1; }\n',
  'vite-pkg/__tests__/work.test.ts': caller('../src/work', 'checks'),
  'vite-pkg/__tests__/holder.fixture.ts': caller('../src/work', 'holds'),
  'jest-pkg/package.json': '{ "scripts": { "test": "jest" } }\n',
  'jest-pkg/jest.config.js': 'module.exports = {};\n',
  'jest-pkg/src/work.ts': 'export function work() { return 2; }\n',
  'jest-pkg/__tests__/work.ts': caller('../src/work', 'jestChecks'),
  'mocha-pkg/package.json': '{ "scripts": { "test": "mocha" } }\n',
  'mocha-pkg/src/work.ts': 'export function work() { return 3; }\n',
  'mocha-pkg/test/work.ts': caller('../src/work', 'mochaChecks'),
};

let root: string;
let db: ReturnType<typeof openDb>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'includes-'));
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  await buildAsync(root, { codeOnly: true, onProgress: () => {} });
  db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
}, 60_000);

afterAll(() => {
  if (db) closeDb(db);
  rmSync(root, { recursive: true, force: true });
});

const testsOf = (pkg: string) =>
  getMonographImpact(db, { name: 'work', filePath: `${pkg}/src/work.ts` }).affectedTests;

describe('selection and the runner include patterns', () => {
  it('leaves out a fixture the vitest include does not match', () => {
    expect(testsOf('vite-pkg')).toEqual(['vite-pkg/__tests__/work.test.ts']);
  });

  it('keeps a file of __tests__ that jest collects by default', () => {
    expect(testsOf('jest-pkg')).toEqual(['jest-pkg/__tests__/work.ts']);
  });

  it('keeps the files of a runner whose patterns are not read', () => {
    expect(testsOf('mocha-pkg')).toEqual(['mocha-pkg/test/work.ts']);
  });
});

describe('declaredIncludes', () => {
  const config = (test: string) => `export default { test: { ${test} } };`;

  it('reads the literal include of the test block, not the coverage one', () => {
    const source = config("coverage: { include: ['src/**'] }, include: ['t/**/*.?(c|m)[jt]s']");
    expect(declaredIncludes(source)).toEqual(['t/**/*.?(c|m)[jt]s']);
  });

  it('says default where none is declared', () => {
    expect(declaredIncludes(config("environment: 'node'"))).toBe('default');
  });

  it('says unknown for patterns that are not literal', () => {
    expect(declaredIncludes(config('include: patterns'))).toBeNull();
    expect(declaredIncludes(config("include: [...base, 'a.ts']"))).toBeNull();
    expect(declaredIncludes(config("projects: [{ test: { include: ['a'] } }]"))).toBeNull();
  });
});
