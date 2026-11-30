// `cleanup --force --dry-run` deleted: --dry-run was ignored whenever --force
// was given. An explicit --dry-run has to win.

import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI } from '../cli-app.js';
import { mkdtempSync } from './tmp-track.js';

describe('cleanup --dry-run', () => {
  let cwd: string;
  let stale: string;
  let printed: string[];

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'cleanup-dry-run-'));
    mkdirSync(join(cwd, '.monomind', 'taskdev'), { recursive: true });
    stale = join(cwd, '.monomind', 'taskdev', 'old.txt');
    writeFileSync(stale, 'x');
    const old = new Date(Date.now() - 30 * 86_400_000);
    utimesSync(stale, old, old);
    printed = [];
    const capture = (chunk: unknown) => {
      printed.push(String(chunk));
      return true;
    };
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    vi.spyOn(console, 'log').mockImplementation(capture);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const run = (...argv: string[]) => new CLI({ interactive: false }).run([...argv, '--no-update']);

  it.each([
    ['--force', '--dry-run'],
    ['--dry-run', '--force'],
    ['-f', '-n'],
  ])('%s %s only previews', async (...argv) => {
    await run('cleanup', '--scratch', ...argv);

    expect(existsSync(stale)).toBe(true);
    expect(printed.join('')).toContain('would remove');
  });

  it('--force alone still deletes', async () => {
    await run('cleanup', '--scratch', '--force');

    expect(existsSync(stale)).toBe(false);
  });
});
