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

test('the internal module is renamed and works directly', () => {
  assert.equal(existsSync('_baseSlice.js'), false);
  assert.equal(existsSync('_sliceArray.js'), true);
  assert.deepEqual(require('./_sliceArray')([10, 20, 30, 40], 1, 3), [20, 30]);
});
test('no source file still requires _baseSlice', () => {
  const stale = walk('.').filter(
    (f) => f.endsWith('.js') && /['"]\.\/_baseSlice['"]/.test(readFileSync(f, 'utf8')),
  );
  assert.deepEqual(stale, []);
});
test('dependent public modules still work', () => {
  assert.deepEqual(require('./chunk')([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(require('./drop')([1, 2, 3], 1), [2, 3]);
  assert.deepEqual(require('./dropRight')([1, 2, 3], 1), [1, 2]);
  assert.deepEqual(require('./take')([1, 2, 3], 2), [1, 2]);
  assert.deepEqual(require('./takeRight')([1, 2, 3], 2), [2, 3]);
  assert.deepEqual(require('./slice')([1, 2, 3, 4], 1, 3), [2, 3]);
  assert.deepEqual(require('./initial')([1, 2, 3]), [1, 2]);
  assert.deepEqual(require('./tail')([1, 2, 3]), [2, 3]);
});
