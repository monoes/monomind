import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

test('equals distinguishes RegExp flags', () => {
  assert.equal(R.equals(/abc/g, /abc/g), true);
  assert.equal(R.equals(/abc/g, /abc/i), false);
  assert.equal(R.equals(/abc/m, /abc/u), false);
  assert.equal(R.equals(/abc/y, /abc/), false);
});
test('uniq, without, and whereEq preserve distinct RegExp flags', () => {
  assert.equal(R.uniq([/a/i, /a/g, /a/m, /a/i]).length, 3);
  assert.equal(R.without([/a/i], [/a/g]).length, 1);
  assert.equal(R.whereEq({ r: /a/g }, { r: /a/i }), false);
});
