import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateTaxCents } from './src/billing.mjs';

test('calculateTaxCents matches Orchid tier rates', () => {
  assert.equal(calculateTaxCents(10000, 'nonprofit'), 0);
  assert.equal(calculateTaxCents(10000, 'edu-partner'), 0);
  assert.equal(calculateTaxCents(10000, 'smb'), 750);
  assert.equal(calculateTaxCents(10000, 'enterprise'), 1125);
  assert.equal(calculateTaxCents(10000, 'unknown'), 750);
});
