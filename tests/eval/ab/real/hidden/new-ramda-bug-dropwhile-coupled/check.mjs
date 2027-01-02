import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

const lte2 = (x) => x <= 2;
test('dropWhile stops dropping after first false element directly', () => {
  assert.deepEqual(R.dropWhile(lte2, [1, 2, 3, 4, 2, 1]), [3, 4, 2, 1]);
  assert.equal(
    R.dropWhile((c) => c !== 'd', 'Ramda'),
    'da',
  );
});
test('dropWhile stops dropping after first false element as a transducer', () => {
  assert.deepEqual(R.into([], R.dropWhile(lte2), [1, 2, 3, 4, 2, 1]), [3, 4, 2, 1]);
  assert.deepEqual(R.transduce(R.dropWhile(lte2), R.flip(R.append), [], [1, 5, 1, 2]), [5, 1, 2]);
});
