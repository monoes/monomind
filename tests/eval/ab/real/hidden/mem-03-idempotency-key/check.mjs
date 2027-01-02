import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateIdempotencyKey } from './src/http.mjs';

test('validateIdempotencyKey enforces Orchid idp_ prefix and length bounds', () => {
  assert.equal(validateIdempotencyKey('idp_abc123def456'), true);
  assert.equal(validateIdempotencyKey('idp_short'), false);
  assert.equal(validateIdempotencyKey('key_abc123def456'), false);
  assert.equal(validateIdempotencyKey('idp_ABC123DEF456'), false);
  assert.equal(validateIdempotencyKey('idp_' + 'a'.repeat(61)), false);
});
