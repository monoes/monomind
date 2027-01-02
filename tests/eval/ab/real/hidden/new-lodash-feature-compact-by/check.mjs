import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const mono = require('./lodash.js');
const compactBy = require('./compactBy');
const arrayCat = require('./array');
const fpCompactBy = require('./fp/compactBy');

const rows = [
  { a: 0, ok: false },
  { a: 1, ok: true },
  { a: '', ok: true },
  { a: 2, ok: false },
];
for (const [name, fn] of [
  ['monolith', mono.compactBy],
  ['modular', compactBy],
  ['array category', arrayCat.compactBy],
]) {
  test(`${name}: compactBy supports function, string, object, and null input`, () => {
    assert.deepEqual(fn(rows, 'a'), [
      { a: 1, ok: true },
      { a: 2, ok: false },
    ]);
    assert.deepEqual(
      fn(rows, (r) => r.ok),
      [
        { a: 1, ok: true },
        { a: '', ok: true },
      ],
    );
    assert.deepEqual(fn(rows, { ok: true }), [
      { a: 1, ok: true },
      { a: '', ok: true },
    ]);
    assert.deepEqual(fn([0, 1, false, 2, '', 3]), [1, 2, 3]);
    assert.deepEqual(fn(null, 'a'), []);
  });
}
test('fp/compactBy is curried and data-last', () => {
  assert.deepEqual(fpCompactBy('a')(rows), [
    { a: 1, ok: true },
    { a: 2, ok: false },
  ]);
  assert.deepEqual(
    fpCompactBy((r) => r.ok, rows),
    [
      { a: 1, ok: true },
      { a: '', ok: true },
    ],
  );
});
