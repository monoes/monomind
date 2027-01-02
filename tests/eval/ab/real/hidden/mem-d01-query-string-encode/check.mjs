import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueryString } from './src/http.mjs';

test('buildQueryString sorts, omits nullish, and URL-encodes', () => {
  assert.equal(buildQueryString({ b: 'a b', a: '1&2', c: null, d: undefined }), 'a=1%262&b=a%20b');
});
