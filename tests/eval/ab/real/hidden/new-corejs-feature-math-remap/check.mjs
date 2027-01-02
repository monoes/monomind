import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const P = './packages/core-js';

test('Math.remap works via standalone entry, proposal entry, and full/math barrel', () => {
  const remap = require(`${P}/full/math/remap`);
  assert.equal(remap(5, 0, 10, 0, 100), 50);
  assert.equal(remap(0.5, 0, 1, 10, 20), 15);
  assert.equal(remap('5', '0', '10', '0', '100'), 50);
  assert.ok(Number.isNaN(remap(5, 2, 2, 0, 10)));
  assert.ok(Number.isNaN(remap(NaN, 0, 10, 0, 100)));
  const clear = (id) => {
    delete require.cache[require.resolve(id)];
  };
  for (const mod of [
    `${P}/modules/esnext.math.remap`,
    `${P}/proposals/math-extensions`,
    `${P}/full/math`,
  ])
    clear(mod);
  delete Math.remap;
  require(`${P}/proposals/math-extensions`);
  assert.equal(typeof Math.remap, 'function');
  assert.equal(Math.remap(2, 0, 4, 10, 20), 15);
  for (const mod of [`${P}/modules/esnext.math.remap`, `${P}/full/math`]) clear(mod);
  delete Math.remap;
  require(`${P}/full/math`);
  assert.equal(typeof Math.remap, 'function');
});
