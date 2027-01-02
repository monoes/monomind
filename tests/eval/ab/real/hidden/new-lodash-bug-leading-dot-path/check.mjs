import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const mono = require('./lodash.js');
const mod = {
  toPath: require('./toPath'),
  get: require('./get'),
  has: require('./has'),
  set: require('./set'),
};
const fpGet = require('./fp/get');

for (const [name, _] of [
  ['monolith', mono],
  ['modular', mod],
]) {
  test(`${name}: leading dot path preserves empty root segment`, () => {
    assert.deepEqual(_.toPath('.a.b'), ['', 'a', 'b']);
    assert.equal(_.get({ '': { a: { b: 42 } } }, '.a.b'), 42);
    assert.equal(_.has({ '': { a: 1 } }, '.a'), true);
    const target = {};
    _.set(target, '.k.v', 9);
    assert.deepEqual(target, { '': { k: { v: 9 } } });
  });
}
test('fp/get resolves leading dot paths', () => {
  assert.equal(fpGet('.a.b')({ '': { a: { b: 7 } } }), 7);
});
