import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const mono = require('./lodash.js');
const mod = {
  slice: require('./slice'),
  takeRight: require('./takeRight'),
  dropRight: require('./dropRight'),
};
const fpTakeRight = require('./fp/takeRight');
for (const [name, _] of [
  ['monolith', mono],
  ['modular', mod],
]) {
  test(`${name}: negative start clamping and negative end offsets work`, () => {
    assert.deepEqual(_.slice([1, 2, 3], -5), [1, 2, 3]);
    assert.deepEqual(_.slice([1, 2, 3], -2), [2, 3]);
    assert.deepEqual(_.slice([1, 2, 3, 4], 1, -1), [2, 3]);
    assert.deepEqual(_.takeRight([1, 2, 3], 5), [1, 2, 3]);
    assert.deepEqual(_.dropRight([1, 2, 3], 5), []);
  });
}
test('fp/takeRight handles counts larger than length', () => {
  assert.deepEqual(fpTakeRight(5)([1, 2, 3]), [1, 2, 3]);
});
