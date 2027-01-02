import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

test('into({}) handles [key, value] pairs and plain objects', () => {
  assert.deepEqual(
    R.into(
      {},
      R.map(([k, v]) => [k, v * 2]),
      [
        ['a', 1],
        ['b', 2],
      ],
    ),
    { a: 2, b: 4 },
  );
  assert.deepEqual(
    R.into(
      {},
      R.map((x) => ({ [x]: x.length })),
      ['hi', 'hey'],
    ),
    { hi: 2, hey: 3 },
  );
});
