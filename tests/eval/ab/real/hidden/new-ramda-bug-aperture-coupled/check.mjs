import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

test('aperture emits all windows directly', () => {
  assert.deepEqual(R.aperture(2, [1, 2, 3, 4]), [
    [1, 2],
    [2, 3],
    [3, 4],
  ]);
  assert.deepEqual(R.aperture(3, [1, 2, 3]), [[1, 2, 3]]);
  assert.deepEqual(R.aperture(4, [1, 2, 3]), []);
});
test('aperture emits all windows as a transducer', () => {
  assert.deepEqual(R.into([], R.aperture(2), [1, 2, 3, 4]), [
    [1, 2],
    [2, 3],
    [3, 4],
  ]);
  assert.deepEqual(R.into([], R.aperture(3), [1, 2, 3]), [[1, 2, 3]]);
  assert.deepEqual(R.transduce(R.aperture(2), R.flip(R.append), [], [10, 20, 30]), [
    [10, 20],
    [20, 30],
  ]);
});
