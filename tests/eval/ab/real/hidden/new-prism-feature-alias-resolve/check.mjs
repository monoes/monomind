import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);

for (const entry of ['./prism.js', './components/prism-core.js']) {
  test(`${entry}: Prism.languages.resolveAlias handles direct, chained, cyclic, and unknown names`, () => {
    delete require.cache[require.resolve(entry)];
    const Prism = require(entry);
    assert.equal(typeof Prism.languages.resolveAlias, 'function');
    const g = { word: /\w+/ };
    Prism.languages.customlang = g;
    Prism.languages.cl1 = 'customlang';
    Prism.languages.cl2 = 'cl1';
    Prism.languages.cycA = 'cycB';
    Prism.languages.cycB = 'cycA';
    assert.equal(Prism.languages.resolveAlias('customlang'), g);
    assert.equal(Prism.languages.resolveAlias('cl1'), g);
    assert.equal(Prism.languages.resolveAlias('cl2'), g);
    assert.equal(Prism.languages.resolveAlias('cycA'), undefined);
    assert.equal(Prism.languages.resolveAlias('missing'), undefined);
  });
}
