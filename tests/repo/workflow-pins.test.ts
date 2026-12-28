import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = resolve(__dirname, '../../.github/workflows');
const workflows = readdirSync(DIR)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((name) => ({ name, text: readFileSync(join(DIR, name), 'utf-8') }));

describe('GitHub workflows', () => {
  it.each(workflows)('$name pins every action to a commit and names its version', ({ text }) => {
    const loose = text
      .split('\n')
      .filter((line) => /^\s*(?:- )?uses:/.test(line))
      .filter((line) => !/uses:\s+\.\//.test(line))
      .filter((line) => !/uses:\s+[\w./-]+@[0-9a-f]{40} # v\d+(?:\.\d+)*\s*$/.test(line));
    expect(loose).toEqual([]);
  });

  it.each(workflows)('$name states its token permissions', ({ text }) => {
    expect(text).toMatch(/^permissions:/m);
  });
});
