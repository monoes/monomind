import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

test('clone handles circular object/array references and clones Date instances', () => {
  const a = { x: 1, when: new Date(1700000000000) };
  a.self = a;
  const c = R.clone(a);
  assert.notEqual(c, a);
  assert.equal(c.x, 1);
  assert.equal(c.self, c);
  assert.notEqual(c.when, a.when);
  assert.equal(c.when.getTime(), a.when.getTime());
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
