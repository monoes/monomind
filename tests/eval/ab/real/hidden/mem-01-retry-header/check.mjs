import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retryConfig } from './src/http.mjs';

test('retryConfig matches Orchid HTTP retry policy', () => {
  assert.deepEqual(retryConfig(), {
    header: 'X-Orchid-Attempt',
    baseDelayMs: 375,
    maxRetries: 4,
    jitter: 0.25,
  });
});
