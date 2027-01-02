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

test('to-length is renamed to clamp-to-length and works', () => {
  assert.equal(existsSync(`${P}/internals/to-length.js`), false);
  assert.equal(existsSync(`${P}/internals/clamp-to-length.js`), true);
  assert.equal(require(`./${P}/internals/clamp-to-length`)(-5), 0);
  assert.equal(require(`./${P}/internals/length-of-array-like`)({ length: 4 }), 4);
  assert.equal(require(`./${P}/internals/string-pad`).start('a', 3, '0'), '00a');
});
test('no file still requires internals/to-length', () => {
  const stale = walk(P).filter(
    (f) => f.endsWith('.js') && /internals\/to-length['"]/.test(readFileSync(f, 'utf8')),
  );
  assert.deepEqual(stale, []);
});
