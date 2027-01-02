import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const grammar = { key: { pattern: /(^|,)\w+/, lookbehind: true } };
for (const entry of ['./prism.js', './components/prism-core.js']) {
  test(`${entry}: lookbehind excludes group 1 from token content`, () => {
    delete require.cache[require.resolve(entry)];
    const Prism = require(entry);
    const tokens = Prism.tokenize('a,b', grammar);
    assert.equal(tokens[0].type, 'key');
    assert.equal(tokens[0].content, 'a');
    assert.equal(tokens[1], ',');
    assert.equal(tokens[2].type, 'key');
    assert.equal(tokens[2].content, 'b');
  });
}
