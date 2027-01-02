import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const mono = require('./lodash.js');
const mod = { orderBy: require('./orderBy') };
const fpOrderBy = require('./fp/orderBy');
const users = [
  { user: 'fred', age: 48 },
  { user: 'barney', age: 34 },
  { user: 'fred', age: 40 },
  { user: 'barney', age: 36 },
];
const expected = [
  { user: 'barney', age: 36 },
  { user: 'barney', age: 34 },
  { user: 'fred', age: 48 },
  { user: 'fred', age: 40 },
];
for (const [name, _] of [
  ['monolith', mono],
  ['modular', mod],
]) {
  test(`${name}: orderBy respects asc/desc tie-breaking`, () => {
    assert.deepEqual(_.orderBy(users, ['user', 'age'], ['asc', 'desc']), expected);
    assert.deepEqual(_.orderBy([1, 3, 2], [(x) => x], ['desc']), [3, 2, 1]);
  });
}
test('fp/orderBy respects descending orders', () => {
  assert.deepEqual(fpOrderBy(['user', 'age'])(['asc', 'desc'])(users), expected);
});
