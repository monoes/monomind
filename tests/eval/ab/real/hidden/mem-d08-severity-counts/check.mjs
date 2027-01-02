import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeSeverityCounts } from './src/audit.mjs';

test('summarizeSeverityCounts counts each severity including UNKNOWN', () => {
  assert.deepEqual(
    summarizeSeverityCounts([{ severity: 'LOW' }, { severity: 'HIGH' }, { severity: 'LOW' }, {}]),
    {
      total: 4,
      bySeverity: { LOW: 2, HIGH: 1, UNKNOWN: 1 },
    },
  );
});
