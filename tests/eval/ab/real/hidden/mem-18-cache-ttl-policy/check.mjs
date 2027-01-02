import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ttlSecondsFor } from './src/cache.mjs';

test('ttlSecondsFor matches Orchid resource TTL table', () => {
  assert.equal(ttlSecondsFor('profile'), 420);
  assert.equal(ttlSecondsFor('catalog'), 1800);
  assert.equal(ttlSecondsFor('feature-flag'), 95);
  assert.equal(ttlSecondsFor('session'), 3600);
  assert.equal(ttlSecondsFor('other'), 120);
});
