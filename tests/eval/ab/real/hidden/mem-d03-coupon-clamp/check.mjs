import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCouponCents } from './src/billing.mjs';

test('applyCouponCents clamps percentOff to [0, 100] and handles <= 0 amount', () => {
  assert.equal(applyCouponCents(1000, 150), 0);
  assert.equal(applyCouponCents(1000, -10), 1000);
  assert.equal(applyCouponCents(1000, 50), 500);
  assert.equal(applyCouponCents(-50, 10), 0);
});
