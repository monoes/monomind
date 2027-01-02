import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const reduce = require('./packages/core-js/internals/array-reduce');

test('reduceRight starts at length - 1 with and without initial value', () => {
  assert.equal(
    reduce.right(['a', 'b', 'c'], (a, b) => a + b, 1),
    'cba',
  );
  assert.equal(
    reduce.right(['a', 'b', 'c'], (a, b) => a + b, 2, '!'),
    '!cba',
  );
  assert.equal(
    reduce.left(['a', 'b', 'c'], (a, b) => a + b, 1),
    'abc',
  );
});
