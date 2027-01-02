import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatCsv } from './src/format.mjs';

test('formatCsv uses BOM, semicolon delimiter, CRLF, and proper quoting', () => {
  const out = formatCsv([
    ['name', 'note'],
    ['a;b', 'say "hi"'],
  ]);
  assert.equal(out, '\uFEFFname;note\r\n"a;b";"say ""hi"""');
});
