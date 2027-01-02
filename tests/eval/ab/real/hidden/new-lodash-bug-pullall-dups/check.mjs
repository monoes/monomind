import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const mono = require('./lodash.js');
const mod = {
  pullAll: require('./pullAll'),
  pullAllBy: require('./pullAllBy'),
  pullAllWith: require('./pullAllWith'),
  pull: require('./pull'),
};
const fpPullAll = require('./fp/pullAll');

for (const [name, _] of [
  ['monolith', mono],
  ['modular', mod],
]) {
  test(`${name}: pullAll / pull / pullAllBy / pullAllWith strip all occurrences`, () => {
    assert.deepEqual(_.pullAll(['a', 'b', 'c', 'a', 'b', 'c'], ['a', 'c']), ['b', 'b']);
    assert.deepEqual(_.pull([1, 2, 1, 3, 1], 1), [2, 3]);
    assert.deepEqual(_.pullAllBy([{ x: 1 }, { x: 2 }, { x: 1 }], [{ x: 1 }], 'x'), [{ x: 2 }]);
    assert.deepEqual(
      _.pullAllWith([1, 2, 1, 2], [2], (a, b) => a === b),
      [1, 1],
    );
  });
}
test('fp/pullAll removes all duplicates immutably', () => {
  assert.deepEqual(fpPullAll(['a', 'c'])(['a', 'b', 'c', 'a', 'c']), ['b']);
});
