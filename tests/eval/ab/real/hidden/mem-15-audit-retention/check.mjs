import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retentionDaysFor } from './src/audit.mjs';

test('retentionDaysFor matches Orchid retention schedule', () => {
  assert.equal(retentionDaysFor('security'), 730);
  assert.equal(retentionDaysFor('billing'), 2555);
  assert.equal(retentionDaysFor('access'), 365);
  assert.equal(retentionDaysFor('debug'), 90);
});
