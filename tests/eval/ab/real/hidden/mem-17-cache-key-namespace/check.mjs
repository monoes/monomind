import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCacheKey } from './src/cache.mjs';

test('buildCacheKey uses v4 prefix, sanitizes segments, and requires tenant', () => {
  assert.equal(
    buildCacheKey({ env: 'Prod', tenant: 'Acme Corp', entity: 'User/Profile', id: '42' }),
    'v4:prod:acme_corp:user_profile:42',
  );
  assert.throws(() => buildCacheKey({ env: 'prod', tenant: '  ', entity: 'x', id: '1' }));
});
