import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);

test('kdl is registered in component manifests and loadable via loader', () => {
  const json = JSON.parse(readFileSync('components.json', 'utf8'));
  assert.ok(json.languages.kdl, 'missing in components.json');
  const Prism = require('./prism.js');
  const loadLanguages = require('./components/index.js');
  loadLanguages(['kdl']);
  assert.ok(Prism.languages.kdl, 'Prism.languages.kdl not loaded');
  const html = Prism.highlight(
    '// hi\nnode key="val" flag=true count=42 {}',
    Prism.languages.kdl,
    'kdl',
  );
  assert.ok(html.includes('token comment'), html);
  assert.ok(html.includes('token string'), html);
  assert.ok(html.includes('token boolean'), html);
  assert.ok(html.includes('token number'), html);
  assert.ok(html.includes('token property'), html);
});
