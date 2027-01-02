import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const toLength = require('./packages/core-js/internals/to-length');
const lengthOfArrayLike = require('./packages/core-js/internals/length-of-array-like');

test('toLength clamps negative values to 0 and caps at MAX_SAFE_INTEGER', () => {
  assert.equal(toLength(-1), 0);
  assert.equal(toLength(-Infinity), 0);
  assert.equal(toLength(NaN), 0);
  assert.equal(toLength(5.9), 5);
  assert.equal(toLength(Infinity), 9007199254740991);
  assert.equal(lengthOfArrayLike({ length: -10 }), 0);
});
