import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateEntryBytes } from './src/cache.mjs';

test('estimateEntryBytes measures exact UTF-8 bytes for string and object values', () => {
  assert.equal(estimateEntryBytes('k', 'é'), 3);
  assert.equal(estimateEntryBytes('k', { a: 1 }), 1 + Buffer.byteLength('{"a":1}', 'utf8'));
});
