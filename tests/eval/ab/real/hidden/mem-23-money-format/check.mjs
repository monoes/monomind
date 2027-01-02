import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatMoney } from './src/format.mjs';

test('formatMoney formats EUR and USD per Orchid style guide', () => {
  assert.equal(formatMoney(123456, 'EUR'), '1.234,56 EUR');
  assert.equal(formatMoney(-500, 'EUR'), '-5,00 EUR');
  assert.equal(formatMoney(123456, 'USD'), '$1,234.56');
  assert.equal(formatMoney(-500, 'USD'), '-$5.00');
});
