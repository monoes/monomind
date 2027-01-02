import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitInstallments } from './src/billing.mjs';

test('splitInstallments distributes remainder across leading items', () => {
  assert.deepEqual(splitInstallments(100, 3), [34, 33, 33]);
  assert.deepEqual(splitInstallments(101, 3), [34, 34, 33]);
  assert.throws(() => splitInstallments(100, 0), RangeError);
});
