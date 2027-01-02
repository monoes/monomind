import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const sort = require('./packages/core-js/internals/array-sort');

test('internal sort preserves relative order of equal elements for length >= 8', () => {
  const items = Array.from({ length: 16 }, (_, i) => ({ k: i % 3, id: i }));
  const sorted = sort(items.slice(), (a, b) => a.k - b.k);
  for (let i = 1; i < sorted.length; i++) {
    assert.ok(sorted[i - 1].k <= sorted[i].k);
    if (sorted[i - 1].k === sorted[i].k) {
      assert.ok(sorted[i - 1].id < sorted[i].id, `unstable at ${i}`);
    }
  }
});
