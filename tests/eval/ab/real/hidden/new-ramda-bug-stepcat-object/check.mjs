import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as R from './source/index.js';

test('into supports both object pair accumulation and string accumulation in order', () => {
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
  assert.equal(
    R.into(
      '',
      R.map((s) => s.toUpperCase()),
      ['a', 'b', 'c'],
    ),
    'ABC',
  );
});
