import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeEmail } from './src/auth.mjs';

test('normalizeEmail trims, lowercases, preserves +tags/dots, and validates @ + domain', () => {
  assert.equal(normalizeEmail('  Alice.Smith+tag@Example.COM  '), 'alice.smith+tag@example.com');
  assert.equal(normalizeEmail('not-an-email'), null);
  assert.equal(normalizeEmail('a@localhost'), null);
  assert.equal(normalizeEmail('a@b@c.com'), null);
});
