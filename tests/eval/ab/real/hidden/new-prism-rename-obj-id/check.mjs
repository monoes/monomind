import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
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

for (const entry of ['./prism.js', './components/prism-core.js']) {
  test(`${entry}: objectKey replaces objId and clone/insertBefore work`, () => {
    delete require.cache[require.resolve(entry)];
    const Prism = require(entry);
    assert.equal(Prism.util.objId, undefined);
    assert.equal(typeof Prism.util.objectKey, 'function');
    const o = {};
    assert.equal(Prism.util.objectKey(o), Prism.util.objectKey(o));
    const g = { a: /a/ };
    g.self = g;
    assert.equal(Prism.util.clone(g).self.a.source, 'a');
  });
}
test('no JS file still references objId', () => {
  const stale = walk('.').filter(
    (f) => f.endsWith('.js') && /\bobjId\b/.test(readFileSync(f, 'utf8')),
  );
  assert.deepEqual(stale, []);
});
