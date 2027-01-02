import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cacheStateHeader } from './src/cache.mjs';

test('cacheStateHeader uses HIT-FRESH, HIT-STALE (180s), and MISS-ORIGIN', () => {
  assert.equal(cacheStateHeader(60, 60), 'HIT-FRESH');
  assert.equal(cacheStateHeader(240, 60), 'HIT-STALE');
  assert.equal(cacheStateHeader(241, 60), 'MISS-ORIGIN');
});
