import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const mono = require('./lodash.js');
const mod = {
  flattenDepth: require('./flattenDepth'),
  flatMapDepth: require('./flatMapDepth'),
  flattenDeep: require('./flattenDeep'),
};
const fpFlattenDepth = require('./fp/flattenDepth');

for (const [name, _] of [
  ['monolith', mono],
  ['modular', mod],
]) {
  test(`${name}: flattenDepth recurses to exact depth 2 and 3`, () => {
    assert.deepEqual(_.flattenDepth([1, [2, [3, [4]], 5]], 2), [1, 2, 3, [4], 5]);
    assert.deepEqual(_.flattenDepth([1, [2, [3, [4]], 5]], 3), [1, 2, 3, 4, 5]);
    assert.deepEqual(_.flattenDepth([1, [2, [3]]], 1), [1, 2, [3]]);
  });
  test(`${name}: flatMapDepth honors depth 2`, () => {
    assert.deepEqual(
      _.flatMapDepth([1, 2], (n) => [[[n, n]]], 2),
      [
        [1, 1],
        [2, 2],
      ],
    );
  });
}
test('fp/flattenDepth honors depth 2', () => {
  assert.deepEqual(fpFlattenDepth(2)([1, [2, [3, [4]], 5]]), [1, 2, 3, [4], 5]);
});
