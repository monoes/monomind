import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCacheControl } from './src/cache.mjs';

test('parseCacheControl parses boolean and numeric directives', () => {
  assert.deepEqual(parseCacheControl('Public, max-age=300, no-transform'), {
    public: true,
    'max-age': 300,
    'no-transform': true,
  });
});
