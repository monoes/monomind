import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

test('takeUntil works directly, curried, with placeholder, and on strings', () => {
  const gt3 = (x) => x > 3;
  assert.deepEqual(R.takeUntil(gt3, [1, 2, 3, 4, 2]), [1, 2, 3]);
  assert.deepEqual(R.takeUntil(gt3)([1, 2, 5, 1]), [1, 2]);
  assert.deepEqual(R.takeUntil(R.__, [1, 2, 4])(gt3), [1, 2]);
  assert.equal(
    R.takeUntil((c) => c === 'd', 'Ramda'),
    'Ram',
  );
});
test('takeUntil dispatches to custom takeUntil method and acts as a short-circuiting transducer', () => {
  const custom = { takeUntil: (fn) => ['custom', fn(5)] };
  assert.deepEqual(
    R.takeUntil((x) => x > 3, custom),
    ['custom', true],
  );
  let calls = 0;
  const pred = (x) => {
    calls++;
    return x === 3;
  };
  assert.deepEqual(R.into([], R.takeUntil(pred), [1, 2, 3, 4, 5, 6]), [1, 2]);
  assert.equal(calls, 3);
});
