import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const flattenIntoArray = require('./packages/core-js/internals/flatten-into-array');

test('flattenIntoArray recurses with depth - 1', () => {
  const out2 = [];
  flattenIntoArray(out2, [1, [2, [3, [4]]]], [1, [2, [3, [4]]]], 2, 0, 2);
  assert.deepEqual(out2, [1, 2, 3, [4]]);
  const out3 = [];
  flattenIntoArray(out3, [1, [2, [3, [4]]]], [1, [2, [3, [4]]]], 2, 0, 3);
  assert.deepEqual(out3, [1, 2, 3, 4]);
});
