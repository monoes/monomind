import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const pad = require('./packages/core-js/internals/string-pad');

test('padStart and padEnd truncate repeated fill strings to exact maxLength', () => {
  assert.equal(pad.start('abc', 8, '123'), '12312abc');
  assert.equal(pad.end('abc', 8, '123'), 'abc12312');
  assert.equal(pad.start('x', 4, 'ab'), 'abax');
  assert.equal(pad.end('x', 4, 'ab'), 'xaba');
  assert.equal(pad.start('abc', 2, '0'), 'abc');
});
