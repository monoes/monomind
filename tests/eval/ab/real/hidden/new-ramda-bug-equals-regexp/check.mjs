import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

test('equals distinguishes RegExp flags and clone preserves all flags', () => {
  assert.equal(R.equals(/abc/g, /abc/i), false);
  assert.equal(R.equals(/abc/im, /abc/i), false);
  assert.equal(R.equals(/abc/gu, /abc/g), false);
  assert.equal(R.equals(/abc/gi, /abc/gi), true);
  const re = /hello\s+world/gim;
  const cloned = R.clone(re);
  assert.notEqual(cloned, re);
  assert.equal(cloned.ignoreCase, true);
  assert.equal(cloned.multiline, true);
  assert.equal(cloned.global, true);
  assert.equal(R.equals(re, cloned), true);
});
