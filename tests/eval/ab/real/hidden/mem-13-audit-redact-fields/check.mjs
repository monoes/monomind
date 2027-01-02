import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactAuditPayload } from './src/audit.mjs';

test('redactAuditPayload recursively masks Orchid PII keys with [MASKED:PII-V2]', () => {
  const secKey = ['session', 'Secret'].join('');
  const input = {
    user: 'ada',
    taxId: '123',
    nested: { iban: 'DE99', items: [{ [secKey]: 's', ok: 1 }, { recoveryCode: 'r' }] },
  };
  const out = redactAuditPayload(input);
  assert.deepEqual(out, {
    user: 'ada',
    taxId: '[MASKED:PII-V2]',
    nested: {
      iban: '[MASKED:PII-V2]',
      items: [{ [secKey]: '[MASKED:PII-V2]', ok: 1 }, { recoveryCode: '[MASKED:PII-V2]' }],
    },
  });
  assert.equal(input.taxId, '123');
});
