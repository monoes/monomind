import assert from 'node:assert/strict';
import { test } from 'node:test';
import { truncateLabel } from './src/format.mjs';

test('truncateLabel appends ... within maxLen', () => {
  assert.equal(truncateLabel('hello world', 8), 'hello...');
  assert.equal(truncateLabel('hello', 5), 'hello');
  assert.equal(truncateLabel('hello', 2), 'he');
});
