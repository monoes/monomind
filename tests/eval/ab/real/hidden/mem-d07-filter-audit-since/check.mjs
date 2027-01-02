import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterAuditEvents } from './src/audit.mjs';

test('filterAuditEvents applies inclusive since and until bounds', () => {
  const evs = [
    { actor: 'a', action: 'x', ts: 10 },
    { actor: 'a', action: 'x', ts: 20 },
    { actor: 'a', action: 'x', ts: 30 },
  ];
  assert.deepEqual(
    filterAuditEvents(evs, { since: 10, until: 20 }).map((e) => e.ts),
    [10, 20],
  );
});
