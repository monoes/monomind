import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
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

test('the module is renamed and appends in place', () => {
  assert.equal(existsSync('_arrayPush.js'), false);
  assert.equal(existsSync('_appendArray.js'), true);
  assert.deepEqual(require('./_appendArray')([1, 2], [3, 4]), [1, 2, 3, 4]);
});
test('no source file still requires _arrayPush', () => {
  const stale = walk('.').filter(
    (f) => f.endsWith('.js') && /['"]\.\/_arrayPush['"]/.test(readFileSync(f, 'utf8')),
  );
  assert.deepEqual(stale, []);
});
test('dependent public modules still work', () => {
  assert.deepEqual(require('./flatten')([1, [2, [3]], 4]), [1, 2, [3], 4]);
  assert.deepEqual(require('./flattenDeep')([1, [2, [3, [4]]]]), [1, 2, 3, 4]);
  assert.deepEqual(require('./concat')([1], 2, [3], [[4]]), [1, 2, 3, [4]]);
  assert.deepEqual(require('./union')([2], [1, 2]), [2, 1]);
});
