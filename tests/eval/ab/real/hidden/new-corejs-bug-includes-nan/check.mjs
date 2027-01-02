import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { includes, indexOf } = require('./packages/core-js/internals/array-includes');

test('includes matches NaN and clamps large negative fromIndex to 0', () => {
  assert.equal(includes([1, NaN, 3], NaN), true);
  assert.equal(includes([1, NaN, 3], NaN, 2), false);
  assert.equal(includes([1, 2, 3], NaN), false);
  assert.equal(includes([10, 20, 30], 10, -100), true);
  assert.equal(indexOf([10, 20, 30], 10, -100), 0);
  assert.equal(indexOf([1, NaN, 3], NaN), -1);
});
