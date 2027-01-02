import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAuditEnvelope } from './src/audit.mjs';

test('buildAuditEnvelope uses audit.v3, orchid-core, and normalized severities', () => {
  assert.deepEqual(buildAuditEnvelope('warning', 'login', { ok: true }), {
    version: 'audit.v3',
    source: 'orchid-core',
    severity: 'MED',
    action: 'login',
    payload: { ok: true },
  });
  assert.equal(buildAuditEnvelope('ERROR', 'x', {}).severity, 'HIGH');
  assert.equal(buildAuditEnvelope('fatal', 'x', {}).severity, 'CRIT');
  assert.equal(buildAuditEnvelope('info', 'x', {}).severity, 'LOW');
});
