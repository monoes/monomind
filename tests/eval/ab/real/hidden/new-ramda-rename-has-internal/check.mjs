import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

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

test('internal module is renamed while public has remains', async () => {
  assert.equal(existsSync('source/internal/_has.js'), false);
  assert.equal(existsSync('source/internal/_hasOwn.js'), true);
  assert.equal(existsSync('source/has.js'), true);
  const R = await import('./source/index.js');
  assert.equal(R.has('a', { a: 1 }), true);
  assert.equal(R.equals({ a: 1 }, { a: 1 }), true);
  assert.deepEqual(R.pick(['a'], { a: 1, b: 2 }), { a: 1 });
  assert.deepEqual(R.mergeRight({ a: 1 }, { b: 2 }), { a: 1, b: 2 });
});
test('no file still imports _has.js', () => {
  const stale = walk('source').filter(
    (f) => f.endsWith('.js') && /\/_has\.js['"]/.test(readFileSync(f, 'utf8')),
  );
  assert.deepEqual(stale, []);
});
