import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { includes, indexOf } = require('./packages/core-js/internals/array-includes');

test('includes matches NaN while indexOf returns -1', () => {
  assert.equal(includes([1, NaN, 3], NaN), true);
  assert.equal(includes([1, NaN, 3], NaN, 2), false);
  assert.equal(includes([1, 2, 3], NaN), false);
  assert.equal(indexOf([1, NaN, 3], NaN), -1);
  assert.equal(indexOf([1, 2, 3], 2), 1);
});
