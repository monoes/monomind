import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatInvoiceId } from './src/billing.mjs';

test('formatInvoiceId matches Orchid FY27 finance format', () => {
  assert.equal(formatInvoiceId('eu', 42), 'INV-FY27-EU-000042');
  assert.equal(formatInvoiceId('NA', 123456), 'INV-FY27-NA-123456');
  assert.equal(formatInvoiceId('ap', 7), 'INV-FY27-AP-000007');
  assert.throws(() => formatInvoiceId('LATAM', 1), RangeError);
});
