import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const mono = require('./lodash.js');
const mod = {
  flattenDepth: require('./flattenDepth'),
  flatMapDepth: require('./flatMapDepth'),
};
for (const [name, _] of [
  ['monolith', mono],
  ['modular', mod],
]) {
  test(`${name}: flattenDepth and flatMapDepth respect default depth 1 and depth >= 2`, () => {
    assert.deepEqual(_.flattenDepth([1, [2, [3]]]), [1, 2, [3]]);
    assert.deepEqual(_.flattenDepth([1, [2, [3, [4]], 5]], 2), [1, 2, 3, [4], 5]);
    assert.deepEqual(
      _.flatMapDepth([1, 2], (n) => [[n, n]]),
      [
        [1, 1],
        [2, 2],
      ],
    );
    assert.deepEqual(
      _.flatMapDepth([1, 2], (n) => [[[n, n]]], 2),
      [
        [1, 1],
        [2, 2],
      ],
    );
  });
}
