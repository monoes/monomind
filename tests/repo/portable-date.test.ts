/** `date -Is` is a GNU abbreviation: macOS date takes only the full format names. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../..');
const ABBREVIATED = /\bdate(?:\s+-[a-zA-Z]+)*\s+-I(?!(?:date|hours|minutes|seconds)?(?!\w))/;

describe('shell scripts', () => {
  it('spell out the date -I format', () => {
    const scripts = execFileSync('git', ['ls-files', '-z', '*.sh'], { cwd: ROOT, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    expect(scripts).toContain('tests/eval/org/trials/idle-end.sh');
    const bad = scripts.flatMap((file) =>
      readFileSync(join(ROOT, file), 'utf8')
        .split('\n')
        .flatMap((line, i) => (ABBREVIATED.test(line) ? [`${file}:${i + 1}`] : [])),
    );
    expect(bad).toEqual([]);
  });
});
