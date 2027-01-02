import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateLateFeeCents } from './src/billing.mjs';

test('calculateLateFeeCents applies 9-day grace, 1450 flat + 1.5%, cap 9500', () => {
  assert.equal(calculateLateFeeCents(100000, 9), 0);
  assert.equal(calculateLateFeeCents(100000, 10), 2950);
  assert.equal(calculateLateFeeCents(1000000, 30), 9500);
});
