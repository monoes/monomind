import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
for (const entry of ['./prism.js', './components/prism-core.js']) {
  test(`${entry}: Token.stringify includes array aliases as CSS classes`, () => {
    delete require.cache[require.resolve(entry)];
    const Prism = require(entry);
    const tok = new Prism.Token('keyword', 'foo', ['alpha', 'beta']);
    const html = Prism.Token.stringify(tok, 'test');
    assert.equal(html, '<span class="token keyword alpha beta">foo</span>');
    const single = new Prism.Token('keyword', 'bar', 'gamma');
    assert.equal(
      Prism.Token.stringify(single, 'test'),
      '<span class="token keyword gamma">bar</span>',
    );
  });
}
