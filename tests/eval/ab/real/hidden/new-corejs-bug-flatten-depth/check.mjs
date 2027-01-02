import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const flattenIntoArray = require('./packages/core-js/internals/flatten-into-array');
const flatSrc = require('node:fs').readFileSync(
  './packages/core-js/modules/es.array.flat.js',
  'utf8',
);

test('flattenIntoArray recurses with depth - 1 and es.array.flat defaults to depth 1', () => {
  const out2 = [];
  flattenIntoArray(out2, [1, [2, [3, [4]]]], [1, [2, [3, [4]]]], 2, 0, 2);
  assert.deepEqual(out2, [1, 2, 3, [4]]);
  const out3 = [];
  flattenIntoArray(out3, [1, [2, [3, [4]]]], [1, [2, [3, [4]]]], 2, 0, 3);
  assert.deepEqual(out3, [1, 2, 3, 4]);
  assert.match(flatSrc, /depthArg\s*===\s*undefined\s*\?\s*1\s*:/);
});
