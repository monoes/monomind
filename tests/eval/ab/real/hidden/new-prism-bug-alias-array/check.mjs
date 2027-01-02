import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
for (const entry of ['./prism.js', './components/prism-core.js']) {
  test(`${entry}: array aliases survive util.encode and Token.stringify and Prism.highlight`, () => {
    delete require.cache[require.resolve(entry)];
    const Prism = require(entry);
    const tok = new Prism.Token('keyword', '<foo>', ['alpha', 'beta']);
    const encoded = Prism.util.encode(tok);
    assert.deepEqual(encoded.alias, ['alpha', 'beta']);
    const html = Prism.Token.stringify(encoded, 'test');
    assert.equal(html, '<span class="token keyword alpha beta">&lt;foo></span>');
    const hi = Prism.highlight('foo', { kw: { pattern: /foo/, alias: ['alpha', 'beta'] } }, 'test');
    assert.equal(hi, '<span class="token kw alpha beta">foo</span>');
  });
}
