import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseLinkHeader } from './src/http.mjs';

test('parseLinkHeader extracts rel->url map', () => {
  assert.deepEqual(
    parseLinkHeader('<https://a.test/2>; rel="next", <https://a.test/9>; rel="last"'),
    {
      next: 'https://a.test/2',
      last: 'https://a.test/9',
    },
  );
  assert.deepEqual(parseLinkHeader(''), {});
});
