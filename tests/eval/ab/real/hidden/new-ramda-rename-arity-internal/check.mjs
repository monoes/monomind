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

test('internal module is renamed and public arity helpers work', async () => {
  assert.equal(existsSync('source/internal/_arity.js'), false);
  assert.equal(existsSync('source/internal/_setArity.js'), true);
  const R = await import('./source/index.js');
  assert.equal(R.curryN(3, (a, b, c) => a + b + c).length, 3);
  assert.equal(R.nAry(2, (a, b, c) => [a, b, c]).length, 2);
  assert.deepEqual(R.flip((a, b) => [a, b])(1, 2), [2, 1]);
  assert.equal(R.partial((a, b, c) => a + b + c, [1])(2, 3), 6);
});
test('no file still imports _arity.js', () => {
  const stale = walk('source').filter(
    (f) => f.endsWith('.js') && /\/_arity\.js['"]/.test(readFileSync(f, 'utf8')),
  );
  assert.deepEqual(stale, []);
});
