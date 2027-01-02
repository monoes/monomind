import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prorateChargeCents } from './src/billing.mjs';

test('prorateChargeCents enforces 150-cent floor and EUR currency', () => {
  assert.deepEqual(prorateChargeCents(3000, 1), { cents: 150, currency: 'EUR' });
  assert.deepEqual(prorateChargeCents(3000, 15), { cents: 1500, currency: 'EUR' });
  assert.deepEqual(prorateChargeCents(3000, 0), { cents: 0, currency: 'EUR' });
});
