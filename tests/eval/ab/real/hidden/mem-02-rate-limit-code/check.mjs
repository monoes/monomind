import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rateLimitResponse } from './src/http.mjs';

test('rateLimitResponse uses Orchid throttle code and 15s rounding', () => {
  assert.deepEqual(rateLimitResponse(1), {
    status: 429,
    code: 'ERR_THROTTLE_ORCHID_88',
    retryAfter: 15,
  });
  assert.deepEqual(rateLimitResponse(16), {
    status: 429,
    code: 'ERR_THROTTLE_ORCHID_88',
    retryAfter: 30,
  });
  assert.deepEqual(rateLimitResponse(30), {
    status: 429,
    code: 'ERR_THROTTLE_ORCHID_88',
    retryAfter: 30,
  });
  assert.deepEqual(rateLimitResponse(0), {
    status: 429,
    code: 'ERR_THROTTLE_ORCHID_88',
    retryAfter: 0,
  });
});
