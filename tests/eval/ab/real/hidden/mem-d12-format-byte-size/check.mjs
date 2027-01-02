import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatByteSize } from './src/format.mjs';

test('formatByteSize formats B, KB, MB, GB using base 1024 and 1 decimal', () => {
  assert.equal(formatByteSize(512), '512 B');
  assert.equal(formatByteSize(1536), '1.5 KB');
  assert.equal(formatByteSize(2 * 1024 ** 2), '2.0 MB');
  assert.equal(formatByteSize(3 * 1024 ** 3), '3.0 GB');
});
