import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

test('clone handles circular object and array references', () => {
  const a = { x: 1 };
  a.self = a;
  const c = R.clone(a);
  assert.notEqual(c, a);
  assert.equal(c.x, 1);
  assert.equal(c.self, c);
  const arr = [1];
  arr.push(arr);
  const ca = R.clone(arr);
  assert.notEqual(ca, arr);
  assert.equal(ca[1], ca);
});
test('clone preserves shared diamond references', () => {
  const shared = { v: 42 };
  const obj = { left: shared, right: shared };
  const cloned = R.clone(obj);
  assert.notEqual(cloned.left, shared);
  assert.equal(cloned.left, cloned.right);
});
