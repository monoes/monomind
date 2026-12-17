/** Every `mastermind:<name>` a shipped prompt tells the model to run exists. */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const exists = (name: string) =>
  existsSync(join(ROOT, '.claude/commands/mastermind', `${name}.md`)) ||
  existsSync(join(ROOT, '.claude/skills', `mastermind-${name}`, 'SKILL.md'));

describe('mastermind skill references', () => {
  it('name a command or skill that ships', () => {
    const files = execFileSync(
      'git',
      ['ls-files', '-z', '--', '.claude', 'packages/@monomind/cli/claude-overlay'],
      { cwd: ROOT, encoding: 'utf8' },
    )
      .split('\0')
      // The alias table of mastermind-execute lists retired names on purpose.
      .filter(
        (f) =>
          (f.endsWith('.md') || f.endsWith('mastermind-activate.cjs')) &&
          !f.endsWith('mastermind-execute/SKILL.md'),
      );
    const missing = files.flatMap((file) =>
      [...readFileSync(join(ROOT, file), 'utf8').matchAll(/mastermind:([a-z][a-z-]*)/g)]
        // `mastermind:principles` is a memory namespace, not a command.
        .filter(([, name]) => name !== 'principles' && !exists(name))
        .map(([ref]) => `${file}: ${ref}`),
    );
    expect(missing).toEqual([]);
  });
});
