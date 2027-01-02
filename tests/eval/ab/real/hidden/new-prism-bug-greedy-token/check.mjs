import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const grammar = {
  comment: { pattern: /\/\/.*/, greedy: true },
  string: { pattern: /"(?:\\.|[^"\\])*"/, greedy: true },
};
for (const entry of ['./prism.js', './components/prism-core.js']) {
  test(`${entry}: greedy pattern does not split an earlier Token`, () => {
    delete require.cache[require.resolve(entry)];
    const Prism = require(entry);
    const tokens = Prism.tokenize('a // "hi"\n"ok"', grammar);
    const comments = tokens.filter((t) => typeof t !== 'string' && t.type === 'comment');
    const strings = tokens.filter((t) => typeof t !== 'string' && t.type === 'string');
    assert.equal(comments.length, 1);
    assert.equal(comments[0].content, '// "hi"');
    assert.equal(strings.length, 1);
    assert.equal(strings[0].content, '"ok"');
  });
}
