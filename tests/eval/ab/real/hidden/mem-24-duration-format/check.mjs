import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDuration } from './src/format.mjs';

test('formatDuration emits compound units, 0s, and <1s per Orchid UI handbook', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(450), '<1s');
  assert.equal(formatDuration(3600_000), '1h');
  assert.equal(formatDuration(90061_000), '1d 1h 1m 1s');
  assert.equal(formatDuration(65_000), '1m 5s');
});
