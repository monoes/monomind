import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const mono = require('./lodash.js');
const mod = { xor: require('./xor'), xorBy: require('./xorBy'), xorWith: require('./xorWith') };
const fpXor = require('./fp/xor');
for (const [name, _] of [
  ['monolith', mono],
  ['modular', mod],
]) {
  test(`${name}: xor / xorBy / xorWith exclude shared elements symmetrically`, () => {
    assert.deepEqual(_.xor([2, 1], [2, 3]), [1, 3]);
    assert.deepEqual(_.xor([1, 2], [2, 3], [3, 4]), [1, 4]);
    assert.deepEqual(_.xorBy([2.1, 1.2], [2.3, 3.4], Math.floor), [1.2, 3.4]);
    assert.deepEqual(
      _.xorWith([{ x: 1 }, { x: 2 }], [{ x: 2 }, { x: 3 }], (a, b) => a.x === b.x),
      [{ x: 1 }, { x: 3 }],
    );
  });
}
test('fp/xor is symmetric', () => {
  assert.deepEqual(fpXor([2, 1])([2, 3]).slice().sort(), [1, 3]);
});
