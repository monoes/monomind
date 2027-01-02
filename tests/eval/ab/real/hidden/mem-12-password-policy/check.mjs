import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePassword } from './src/auth.mjs';

test('validatePassword enforces length 14, digit, symbol set, and no orchid', () => {
  assert.equal(validatePassword('alpha-bravo-99!'), true);
  assert.equal(validatePassword('short9!'), false);
  assert.equal(validatePassword('no-digits-here!!'), false);
  assert.equal(validatePassword('no-symbol-here99'), false);
  assert.equal(validatePassword('MyOrchidPass99!'), false);
});
