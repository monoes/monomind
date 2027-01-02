import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isValidApiToken } from './src/auth.mjs';

test('isValidApiToken enforces mmk_live_/mmk_test_, length 40, lowercase', () => {
  assert.equal(isValidApiToken('mmk_live_' + 'a1'.repeat(15) + 'z'), true);
  assert.equal(isValidApiToken('mmk_test_' + '9b'.repeat(15) + '0'), true);
  assert.equal(isValidApiToken('mmk_live_' + 'A1'.repeat(15) + 'z'), false);
  assert.equal(isValidApiToken('mmk_live_short'), false);
  assert.equal(isValidApiToken('sk_live_' + 'a'.repeat(32)), false);
});
