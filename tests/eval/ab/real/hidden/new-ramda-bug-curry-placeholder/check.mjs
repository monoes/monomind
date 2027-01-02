import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

test('placeholder partial application works across _curry2, _curry3, and _curryN', () => {
  // Hits _curry2
  assert.equal(R.subtract(R.__, 3)(10), 7);
  // Hits _curry3
  assert.deepEqual(R.slice(R.__, 3, R.__)(1, [10, 20, 30, 40]), [20, 30]);
  // Hits _curryN (decrementing left on placeholders invokes too early)
  const f4 = R.curryN(4, (a, b, c, d) => [a, b, c, d]);
  const s1 = f4(R.__, 2, R.__);
  assert.equal(typeof s1, 'function');
  const s2 = s1(1);
  assert.equal(typeof s2, 'function');
  assert.deepEqual(s2(3)(4), [1, 2, 3, 4]);
});
