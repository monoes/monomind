import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
for (const entry of ['./prism.js', './components/prism-core.js']) {
  test(`${entry}: hooks.run executes every registered callback in order`, () => {
    delete require.cache[require.resolve(entry)];
    const Prism = require(entry);
    const seen = [];
    Prism.hooks.add('ab-test-hook', (e) => seen.push('first:' + e.v));
    Prism.hooks.add('ab-test-hook', (e) => seen.push('second:' + e.v));
    Prism.hooks.add('ab-test-hook', (e) => seen.push('third:' + e.v));
    Prism.hooks.run('ab-test-hook', { v: 1 });
    assert.deepEqual(seen, ['first:1', 'second:1', 'third:1']);
  });
}
