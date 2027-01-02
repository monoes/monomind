import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasRequiredScopes } from './src/auth.mjs';

test('hasRequiredScopes requires all scopes or * wildcard', () => {
  assert.equal(hasRequiredScopes(['read', 'write'], ['read', 'write']), true);
  assert.equal(hasRequiredScopes(['read'], ['read', 'write']), false);
  assert.equal(hasRequiredScopes(['*'], ['read', 'admin']), true);
  assert.equal(hasRequiredScopes([], []), true);
});
