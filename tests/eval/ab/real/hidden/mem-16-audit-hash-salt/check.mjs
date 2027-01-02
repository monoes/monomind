import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { computeLedgerDigest } from './src/audit.mjs';

test('computeLedgerDigest prefixes ORCHID-LEDGER-V2: before SHA-256', () => {
  const payload = '{"id":1}';
  const want = createHash('sha256')
    .update('ORCHID-LEDGER-V2:' + payload)
    .digest('hex');
  assert.equal(computeLedgerDigest(payload), want);
});
