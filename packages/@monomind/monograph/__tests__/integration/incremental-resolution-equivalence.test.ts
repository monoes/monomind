/**
 * Changes that can alter what an UNCHANGED file resolves to. Each must leave the
 * same graph a forced full build leaves (see helpers/graph-parity.ts). The
 * Python and Go cases take the full build: a sync covers TS/JS and documents.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildAsync,
  buildIncrementalAsync,
  runGlobalPhasesAsync,
} from '../../src/pipeline/orchestrator.js';
import { diffSnapshots, snapshot } from '../helpers/graph-parity.js';

type Files = Record<string, string | null>;
const root = mkdtempSync(join(tmpdir(), 'mg-res-eq-'));
const quiet = { onProgress: () => {} };
afterAll(() => rmSync(root, { recursive: true, force: true }));

function put(repo: string, files: Files): void {
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) rmSync(join(repo, rel), { force: true });
    else {
      mkdirSync(dirname(join(repo, rel)), { recursive: true });
      writeFileSync(join(repo, rel), content);
    }
  }
}

const CALLER = 'export function main() {\n  helper();\n  return new Widget().spin();\n}\n';
const HELPER = 'export function helper() {\n  return 1;\n}\n';
const WIDGET = 'export class Widget {\n  turn() {\n    return 1;\n  }\n}\n';

const CASES: Array<[string, Files, Files]> = [
  ['adds a function an unchanged file calls without importing', { 'a.ts': CALLER }, { 'h.ts': HELPER }],
  [
    'defines the same name a second time',
    { 'a.ts': CALLER, 'h.ts': HELPER },
    { 'other.ts': HELPER },
  ],
  [
    'removes one of two same-named definitions',
    { 'a.ts': CALLER, 'h.ts': HELPER, 'other.ts': HELPER },
    { 'other.ts': null },
  ],
  [
    'renames a function an unchanged file calls without importing',
    { 'a.ts': CALLER, 'h.ts': HELPER, 'z.ts': 'export const z = 1;\n' },
    { 'h.ts': 'export function helper2() {\n  return 1;\n}\n' },
  ],
  [
    'adds a method an unchanged caller invokes',
    { 'a.ts': `import { Widget } from './w';\n${CALLER}`, 'w.ts': WIDGET },
    { 'w.ts': 'export class Widget {\n  spin() {\n    return 2;\n  }\n}\n' },
  ],
  [
    'adds an export behind a star barrel',
    {
      'a.ts': "import { later } from './index';\nexport const run = () => later();\n",
      'index.ts': "export * from './impl';\n",
      'impl.ts': 'export const now = 1;\n',
    },
    { 'impl.ts': 'export const now = 1;\nexport function later() {}\n' },
  ],
  [
    'adds a base class method a subclass in another file calls',
    {
      'base.ts': 'export class Base {}\n',
      'sub.ts': "import { Base } from './base';\nexport class Sub extends Base {\n  go() {\n    this.shared();\n  }\n}\n",
    },
    { 'base.ts': 'export class Base {\n  shared() {}\n}\n' },
  ],
  [
    'deletes a file that imported a symbol without calling it',
    {
      'm.ts': HELPER,
      'user.ts': "import { helper } from './m';\nexport const list = [helper];\n",
      'other.ts': "import { helper } from './m';\nexport const more = [helper];\n",
    },
    { 'user.ts': null },
  ],
  [
    'adds a test for an existing module',
    { 'src/m.ts': HELPER },
    { 'src/m.test.ts': "import { helper } from './m';\nit('h', () => helper());\n" },
  ],
  [
    'edits a Python module others import',
    {
      'pkg/__init__.py': '',
      'pkg/a.py': 'from pkg.b import f\ndef g():\n  return f()\n',
      'pkg/b.py': 'def f():\n  return 1\n',
    },
    { 'pkg/b.py': 'def f2():\n  return 1\n' },
  ],
  [
    'adds a Python function an unchanged module calls',
    { 'a.py': 'def g():\n  return f()\n' },
    { 'b.py': 'def f():\n  return 1\n' },
  ],
  [
    'edits a Go function in a package',
    {
      'go.mod': 'module x\n',
      'main.go': 'package main\nimport "x/u"\nfunc main(){ u.F() }\n',
      'u/u.go': 'package u\nfunc F(){}\n',
    },
    { 'u/u.go': 'package u\nfunc G(){}\n' },
  ],
  [
    'adds a document naming an unchanged symbol',
    { 'h.ts': HELPER },
    { 'docs/h.md': '# H\n\n`helper` does it. #one #two\n' },
  ],
  [
    'removes the only document',
    { 'h.ts': HELPER, 'docs/h.md': '# H\n\n`helper` does it. #one #two\n' },
    { 'docs/h.md': null },
  ],
];

describe('incremental sync equals a full build when resolution can move', () => {
  it.each(CASES)('%s', async (name, initial, change) => {
    const repo = join(root, name.replace(/\W+/g, '-'));
    put(repo, { '.gitignore': '.monomind/\n', ...initial });
    execFileSync('git', ['init', '-q', repo]);
    await buildAsync(repo, quiet);
    put(repo, change);
    await buildIncrementalAsync(repo, undefined, quiet);
    await runGlobalPhasesAsync(repo, quiet);

    const copy = `${repo}-full`;
    cpSync(repo, copy, { recursive: true, preserveTimestamps: true });
    rmSync(join(copy, '.monomind'), { recursive: true, force: true });
    await buildAsync(copy, { ...quiet, force: true });
    const db = (r: string) => join(r, '.monomind', 'monograph.db');
    expect(diffSnapshots(await snapshot(db(repo)), await snapshot(db(copy)))).toEqual({});
  });
});
