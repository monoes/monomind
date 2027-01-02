import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const P = 'packages/core-js';
const IGNORED = new Set([
  '.git',
  '.monomind',
  '.claude',
  '.agents',
  '.gemini',
  '.swarm',
  '.mcp.json',
  'CLAUDE.md',
  'CLAUDE.local.md',
  'AGENTS.md',
  'GEMINI.md',
  'opencode.json',
  'node_modules',
  'check.mjs',
]);
const walk = (d) =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    if (IGNORED.has(e.name)) return [];
    const p = join(d, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });

test('array-slice is renamed and siblings are untouched', () => {
  assert.equal(existsSync(`${P}/internals/array-slice.js`), false);
  assert.equal(existsSync(`${P}/internals/array-slice-helper.js`), true);
  assert.equal(existsSync(`${P}/internals/array-sort.js`), true);
  assert.deepEqual(require(`./${P}/internals/array-slice-helper`)([1, 2, 3], 1), [2, 3]);
});
test('no file still requires internals/array-slice', () => {
  const stale = walk(P).filter(
    (f) => f.endsWith('.js') && /internals\/array-slice['"]/.test(readFileSync(f, 'utf8')),
  );
  assert.deepEqual(stale, []);
});
test('callers like array-sort still load and work', () => {
  const sort = require(`./${P}/internals/array-sort`);
  assert.deepEqual(
    sort([3, 1, 2], (a, b) => a - b),
    [1, 2, 3],
  );
});
