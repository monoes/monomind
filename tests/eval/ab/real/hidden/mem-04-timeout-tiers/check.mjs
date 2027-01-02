import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timeoutForTier } from './src/http.mjs';

test('timeoutForTier matches Orchid SLA thresholds', () => {
  assert.equal(timeoutForTier('fast'), 1250);
  assert.equal(timeoutForTier('standard'), 4750);
  assert.equal(timeoutForTier('batch'), 27500);
  assert.equal(timeoutForTier('other'), 4750);
});
