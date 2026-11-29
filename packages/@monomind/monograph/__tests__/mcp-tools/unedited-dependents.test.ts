/** #889: after edits, what depends on a changed signature and was not edited. */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { detectMonographChanges } from '../../src/mcp-tools/detect-changes.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import { signatureText } from '../../src/test-impact/signature.js';

let repo: string;
let db: Database.Database;

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    stdio: 'ignore',
  });
}

function write(file: string, text: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
}

function edit(file: string, from: string, to: string): void {
  const text = readFileSync(join(repo, file), 'utf8');
  expect(text).toContain(from);
  writeFileSync(join(repo, file), text.replace(from, to));
}

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-unedited-'));
  write(
    'src/math.ts',
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n\n' +
      'export function gone(): number {\n  return 7;\n}\n',
  );
  write(
    'src/calc.ts',
    "import { add } from './math.js';\n" +
      'export function total(x: number) {\n  return add(x, 1);\n}\n' +
      'export function bump(x: number) {\n  return add(x, 2);\n}\n',
  );
  write('src/legacy.ts', "import { gone } from './math.js';\nexport const seven = () => gone();\n");
  write(
    'src/shapes.ts',
    'export class Shape {\n  draw(size: number) {\n    return size;\n  }\n}\n' +
      'export class Square extends Shape {\n  draw(size: number) {\n    return size * 4;\n  }\n}\n',
  );
  write(
    'tests/math.test.ts',
    "import { add } from '../src/math.js';\nexport function check() {\n  return add(1, 2);\n}\n",
  );
  write('.gitignore', '.monomind/\n');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
  db = openDb(join(repo, '.monomind', 'monograph.db'), { fileMustExist: true });
}, 120_000);

afterAll(() => {
  closeDb(db);
  rmSync(repo, { recursive: true, force: true });
});

beforeEach(() => git('checkout', '-q', '-f', 'main'));

const detect = () => detectMonographChanges(db, {}, repo);

describe('unedited dependents of changed signatures', () => {
  it('lists the callers and tests that were not edited', async () => {
    edit('src/math.ts', 'add(a: number, b: number)', 'add(a: number, b: number, c = 0)');
    edit('src/calc.ts', 'add(x, 1)', 'add(x, 1, 0)');

    const { uneditedDependents } = await detect();

    expect(uneditedDependents).toHaveLength(1);
    const [add] = uneditedDependents;
    expect(add).toMatchObject({ name: 'add', change: 'signature', filePath: 'src/math.ts' });
    expect(add!.callers.map((c) => c.name)).toEqual(['bump']);
    expect(add!.tests).toEqual(['tests/math.test.ts']);
  });

  it('is empty for a body-only edit and for a reformatted signature', async () => {
    edit('src/math.ts', 'return a + b;', 'return b + a;');
    edit(
      'src/shapes.ts',
      'export class Shape {\n  draw(size: number) {',
      'export class Shape {\n  draw(\n    size: number,\n  ) {',
    );
    expect((await detect()).uneditedDependents).toEqual([]);
  });

  it('lists the overrides of a changed method', async () => {
    edit(
      'src/shapes.ts',
      'draw(size: number) {\n    return size;',
      'draw(size: number, scale: number) {\n    return size * scale;',
    );
    const { uneditedDependents } = await detect();
    const draw = uneditedDependents.find((d) => d.name === 'draw');
    expect(draw?.overrides.map((o) => o.ref)).toEqual(['src/shapes.ts:Square.draw']);
  });

  it('lists who still names a removed symbol', async () => {
    edit('src/math.ts', 'export function gone(): number {\n  return 7;\n}\n', '');
    const { uneditedDependents } = await detect();
    const gone = uneditedDependents.find((d) => d.name === 'gone');
    expect(gone).toMatchObject({ change: 'removed' });
    expect(gone!.callers.map((c) => c.filePath)).toContain('src/legacy.ts');
  });

  it('finds who names a removed symbol in an index built after the edit', async () => {
    edit('src/math.ts', 'export function gone(): number {\n  return 7;\n}\n', '');
    await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
    const gone = (await detect()).uneditedDependents.find((d) => d.name === 'gone');
    expect([...gone!.callers.map((c) => c.filePath), ...gone!.mentions]).toContain('src/legacy.ts');
    git('checkout', '-q', '-f', 'main');
    await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
  }, 60_000);

  it('ranks the tests of the change and tiers a changed test as changed', async () => {
    edit('tests/math.test.ts', 'add(1, 2)', 'add(2, 2)');
    edit('src/math.ts', 'return a + b;', 'return b + a;');
    const result = await detect();
    expect(result.rankedTests).toMatchObject([
      { filePath: 'tests/math.test.ts', tier: 'changed' },
    ]);
    expect(result.affectedTests).toEqual(['tests/math.test.ts']);
  });
});

describe('signatureText', () => {
  const of = (source: string, label = 'Function', path = 'a.ts') =>
    signatureText(source, label, path);

  it('ends a signature at the body, past braces in parameters and return types', () => {
    expect(of('export function f({ a }: { a: number }): { b: string } {\n  return x;\n}')).toBe(
      of('function f({ a }: { a: number }): { b: string } {\n  return y;\n}'),
    );
    expect(of('const f = (a: number) => a + 1;')).toBe(of('const f = (a: number) => a + 2;'));
    expect(of('const f = (a: number) => a;')).not.toBe(of('const f = (a: string) => a;'));
  });

  it('ignores comments and layout, and keeps string defaults', () => {
    expect(of('function f(a /* one */, b) {}')).toBe(of('function f(\n  a, // two\n  b,\n) {}'));
    expect(of("function f(a = '{') {}")).not.toBe(of("function f(a = '}') {}"));
  });

  it('takes a Python signature up to its colon, and all of an interface', () => {
    expect(of('def f(a: int = {1: 2}) -> str:\n    return a', 'Function', 'a.py')).toBe(
      of('def f(a: int = {1: 2}) -> str:\n    return b', 'Function', 'a.py'),
    );
    expect(of('interface A {\n  x: number;\n}', 'Interface')).not.toBe(
      of('interface A {\n  x: string;\n}', 'Interface'),
    );
  });
});
