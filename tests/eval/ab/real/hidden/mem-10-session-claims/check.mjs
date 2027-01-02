import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifySessionClaims } from './src/auth.mjs';

test('verifySessionClaims enforces Orchid issuer, audience, skew, and alg', () => {
  const ok = { iss: 'urn:orchid:auth:v4', aud: 'svc-gateway', alg: 'EdDSA', exp: 1000, nbf: 900 };
  assert.equal(verifySessionClaims(ok, 1044), true);
  assert.equal(verifySessionClaims(ok, 1045), false);
  assert.equal(verifySessionClaims(ok, 855), true);
  assert.equal(verifySessionClaims(ok, 854), false);
  assert.equal(verifySessionClaims({ ...ok, alg: 'none' }, 950), false);
  assert.equal(verifySessionClaims({ ...ok, iss: 'other' }, 950), false);
  assert.equal(verifySessionClaims({ ...ok, aud: 'other' }, 950), false);
});
