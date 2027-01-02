import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
for (const entry of ['./prism.js', './components/prism-core.js']) {
  test(`${entry}: util.clone handles both cyclic objects and cyclic arrays`, () => {
    delete require.cache[require.resolve(entry)];
    const Prism = require(entry);
    const g = { word: /\w+/ };
    g.block = { pattern: /\{[^}]*\}/, inside: g };
    const cloned = Prism.util.clone(g);
    assert.notEqual(cloned, g);
    assert.equal(cloned.block.inside, cloned);
    const arr = [1];
    arr.push(arr);
    const ca = Prism.util.clone(arr);
    assert.notEqual(ca, arr);
    assert.equal(ca[1], ca);
  });
}
