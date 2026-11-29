/** #889: a runnable command for the selected tests. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testCommands } from '../../src/test-impact/command.js';

let repo: string;

function write(file: string, text = ''): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'mg-command-'));
  write('pnpm-lock.yaml');
  write('package.json', '{"devDependencies":{"vitest":"^4"}}');
  write('tests/root.test.ts', "import { it } from 'vitest';\n");
  write('packages/a/package.json', '{"name":"a","scripts":{"test":"vitest run"}}');
  write('packages/a/src/one.test.ts');
  write('packages/a/src/two.test.ts');
  write('packages/j/package.json', '{"devDependencies":{"jest":"^30"}}');
  write('packages/j/__tests__/j.js');
  write('packages/n/package.json', '{"name":"n"}');
  write('packages/n/test/node.test.mjs', "import test from 'node:test';\n");
  write('py/test_thing.py');
  write('go/pkg/thing_test.go');
  write("packages/a/src/odd name's.test.ts");
  write('packages/a/-dash.test.ts');
  write('docs/test_notes.zig');
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('testCommands', () => {
  it('runs each package’s tests from that package with its runner', () => {
    const { commands, unrunnable } = testCommands(repo, [
      'packages/a/src/one.test.ts',
      'tests/root.test.ts',
      'packages/a/src/two.test.ts',
      'packages/j/__tests__/j.js',
      'packages/n/test/node.test.mjs',
    ]);
    expect(commands).toEqual([
      '(cd packages/a && pnpm exec vitest run src/one.test.ts src/two.test.ts)',
      'pnpm exec vitest run tests/root.test.ts',
      '(cd packages/j && pnpm exec jest --runTestsByPath __tests__/j.js)',
      '(cd packages/n && node --test test/node.test.mjs)',
    ]);
    expect(unrunnable).toEqual([]);
  });

  it('runs Python and Go tests with their own runners', () => {
    expect(testCommands(repo, ['py/test_thing.py', 'go/pkg/thing_test.go']).commands).toEqual([
      'python -m pytest py/test_thing.py',
      'go test ./go/pkg',
    ]);
  });

  it('quotes paths so that no file name is read as shell or as an option', () => {
    const { commands } = testCommands(repo, [
      "packages/a/src/odd name's.test.ts",
      'packages/a/-dash.test.ts',
    ]);
    expect(commands).toEqual([
      "(cd packages/a && pnpm exec vitest run 'src/odd name'\\''s.test.ts' ./-dash.test.ts)",
    ]);
  });

  it('names the files it has no command for, and ignores ones that are gone', () => {
    const result = testCommands(repo, ['docs/test_notes.zig', 'tests/gone.test.ts', '../x.test.ts']);
    expect(result.commands).toEqual([]);
    expect(result.unrunnable).toEqual(['docs/test_notes.zig']);
  });
});
