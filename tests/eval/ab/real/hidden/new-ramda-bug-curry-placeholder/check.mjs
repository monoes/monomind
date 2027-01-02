import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

test('curryN keeps remaining arity accurate with placeholders', () => {
  const f = R.curryN(3, (a, b, c) => [a, b, c]);
  const g = f(R.__, 2, R.__);
  assert.equal(g.length, 2);
  const h = g(1);
  assert.equal(h.length, 1);
  assert.deepEqual(h(3), [1, 2, 3]);
  assert.equal(f(R.__, 2, 3).length, 1);
  assert.deepEqual(f(R.__, 2, 3)(1), [1, 2, 3]);
});
