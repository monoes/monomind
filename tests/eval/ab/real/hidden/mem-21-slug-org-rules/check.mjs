import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatSlug } from './src/format.mjs';

test('formatSlug applies Orchid 48-char cap and reserved-word org- prefix', () => {
  assert.equal(formatSlug('Hello, World!'), 'hello-world');
  assert.equal(formatSlug('Admin'), 'org-admin');
  assert.equal(formatSlug('billing'), 'org-billing');
  assert.equal(formatSlug('metrics'), 'org-metrics');
  assert.equal(formatSlug('a'.repeat(47) + ' bb'), 'a'.repeat(47));
});
