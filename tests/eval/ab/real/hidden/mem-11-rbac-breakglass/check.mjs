import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canAccessBreakglass } from './src/auth.mjs';

test('canAccessBreakglass enforces breakglass-ops ticket and 7200s TTL', () => {
  assert.equal(canAccessBreakglass('admin', null), true);
  assert.equal(
    canAccessBreakglass('breakglass-ops', { ticketId: 'INC-12345', now: 100, expiresAt: 7300 }),
    true,
  );
  assert.equal(
    canAccessBreakglass('breakglass-ops', { ticketId: 'INC-12345', now: 100, expiresAt: 7301 }),
    false,
  );
  assert.equal(
    canAccessBreakglass('breakglass-ops', { ticketId: 'INC-1234', now: 100, expiresAt: 500 }),
    false,
  );
  assert.equal(
    canAccessBreakglass('viewer', { ticketId: 'INC-12345', now: 100, expiresAt: 500 }),
    false,
  );
});
