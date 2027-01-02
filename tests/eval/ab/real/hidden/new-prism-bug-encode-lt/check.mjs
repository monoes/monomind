import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
for (const entry of ['./prism.js', './components/prism-core.js']) {
  test(`${entry}: util.encode escapes < and Token.stringify escapes attribute quotes`, () => {
    delete require.cache[require.resolve(entry)];
    const Prism = require(entry);
    assert.equal(Prism.util.encode('<a & b>'), '&lt;a &amp; b>');
    const out = Prism.highlight('if (a < b) {}', { keyword: /\bif\b/ }, 'test');
    assert.ok(out.includes('&lt;'), out);
    assert.ok(!out.includes('< b'), out);
    Prism.hooks.add('wrap', (env) => {
      env.attributes['data-x'] = 'a"b';
    });
    const attrHtml = Prism.Token.stringify(new Prism.Token('kw', 'hi'), 'test');
    assert.ok(attrHtml.includes('data-x="a&quot;b"'), attrHtml);
  });
}
