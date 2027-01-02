import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evictEntries } from './src/cache.mjs';

test('evictEntries triggers at >85% watermark and evicts oldest down to 60%', () => {
  const arr = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  assert.deepEqual(evictEntries(arr.slice(0, 8), 10), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(evictEntries(arr, 10), [4, 5, 6, 7, 8, 9]);
});
