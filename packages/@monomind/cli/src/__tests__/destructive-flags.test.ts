// The parser allows unknown flags, so `doc remove x --dry-run` removed x and
// `org delete x --yes --dry-run` deleted the org. A command that deletes or
// overwrites data must refuse what it does not recognise, before it changes
// anything.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI } from '../cli-app.js';
import { loadAllCommands } from '../commands/index.js';
import { DESTRUCTIVE_COMMANDS, destructiveFlagErrors } from '../destructive-flags.js';
import { CommandParser } from '../parser.js';
import type { Command } from '../types.js';
import { mkdtempSync } from './tmp-track.js';

const commands = await loadAllCommands();

function chainOf(path: string): Command[] {
  const chain: Command[] = [];
  let level: Command[] = commands;
  for (const name of path.split(' ')) {
    const next = level.find((c) => c.name === name);
    if (!next) throw new Error(`no such command: ${path}`);
    chain.push(next);
    level = next.subcommands ?? [];
  }
  return chain;
}

/** Parse argv as the CLI does, then run the destructive-flag check. */
function check(path: string, ...argv: string[]): string[] {
  const chain = chainOf(path);
  const parser = new CommandParser({ allowUnknownFlags: true });
  parser.registerCommand(chain[0]);
  const parsed = parser.parse([...path.split(' '), ...argv]);
  return destructiveFlagErrors(chain, parsed.flags, parsed.positional, parser.getGlobalOptions());
}

describe('destructive command list', () => {
  it('names only real commands', () => {
    for (const path of DESTRUCTIVE_COMMANDS) expect(() => chainOf(path)).not.toThrow();
  });

  it.each([
    'doc remove',
    'doc gc',
    'doc reconcile',
    'memory delete',
    'memory cleanup',
    'memory import',
    'memory relink',
    'cleanup',
    'session delete',
    'org delete',
    'init upgrade',
    'config reset',
    'browse state',
    // Found on the second pass: each has a verb that deletes.
    'org memory',
    'security audit',
    'design ignores',
  ])('covers %s', (path) => {
    expect(DESTRUCTIVE_COMMANDS.has(path)).toBe(true);
  });

  it('leaves agent exec and its error protocol alone', () => {
    expect(DESTRUCTIVE_COMMANDS.has('agent exec')).toBe(false);
    expect(check('agent exec', '--frobnicate')).toEqual([]);
  });

  it('does not touch commands that only read', () => {
    expect(check('doc list', '--frobnicate')).toEqual([]);
  });
});

describe('destructiveFlagErrors', () => {
  const paths = [...DESTRUCTIVE_COMMANDS];

  it.each(paths)('%s refuses an unknown flag and says nothing changed', (path) => {
    const errors = check(path, 'target', '--frobnicate');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('--frobnicate');
    expect(errors[0]).toContain(`monomind ${path}`);
    expect(errors[0]).toContain('Nothing was changed');
  });

  it.each(paths)('%s accepts --dry-run only when it declares it', (path) => {
    const declares = chainOf(path)
      .at(-1)
      ?.options?.some((o) => o.name === 'dry-run');
    const errors = check(path, '--dry-run');
    if (declares) expect(errors).toEqual([]);
    else expect(errors.join()).toContain('has no --dry-run');
  });

  it.each(paths)('%s accepts its own and the global options', (path) => {
    const own = chainOf(path).at(-1)?.options ?? [];
    const argv = own.map((o) =>
      o.type === 'boolean' ? `--${o.name}` : `--${o.name}=${o.choices?.[0] ?? '1'}`,
    );
    expect(check(path, ...argv, '--verbose', '--format', 'json', '--no-color', '-Q')).toEqual([]);
  });

  it('refuses a boolean given a value that is neither true nor false', () => {
    // `--dry-run=yes` read as "not a dry run" and deleted.
    for (const value of ['yes', '1', 'on']) {
      expect(check('doc gc', `--dry-run=${value}`).join()).toContain(
        '--dry-run takes true or false',
      );
    }
    expect(check('cleanup', '--force=no').join()).toContain('--force takes true or false');
    expect(check('doc gc', '--dry-run=false')).toEqual([]);
  });

  it('refuses unknown short flags and unknown negations', () => {
    expect(check('session delete', 'id', '-z').join()).toContain('-z');
    expect(check('memory delete', '-k', 'k', '--no-backup').join()).toContain('--no-backup');
  });

  it('refuses a flag typed with a typographic dash', () => {
    expect(check('doc remove', 'a.md', '\u2014dry-run').join()).toContain('Nothing was changed');
    expect(check('doc remove', 'a.md', '\u2013dry-run').join()).toContain('Nothing was changed');
    // A file whose name starts with a dash is not a flag.
    expect(check('doc ingest', '\u2014 notes.md', '\u2013draft.md')).toEqual([]);
  });

  it('does not let a parent option of the same name through', () => {
    // init declares --dry-run; init upgrade does not and would upgrade.
    expect(check('init upgrade', '--dry-run').join()).toContain('has no --dry-run');
  });

  it.each([
    // Flags these commands read (or answer with their own message) already.
    ['init skills', '--force'],
    // The installed edit hook suggests `security scan --path <file>`.
    ['security scan', '--path', 'src'],
    ['init hooks', '--force'],
    ['init wizard', '--pin', 'latest'],
    ['decision providers configure', '--json', '--key', 'k', '--api-key', 'k'],
    ['decision providers remove', '--json'],
    ['platforms setup', '--dry-run', '--yes'],
    // Preview by default, so --dry-run has to keep meaning "preview".
    ['doc reconcile', '--dry-run'],
    ['memory cleanup', '--dry-run'],
  ])('%s accepts %s', (path, ...argv) => {
    expect(check(path, ...argv)).toEqual([]);
  });

  it.each(['doc reconcile', 'memory cleanup'])(
    '%s refuses --apply with --dry-run',
    async (path) => {
      const printed: string[] = [];
      const capture = (chunk: unknown) => {
        printed.push(String(chunk));
        return true;
      };
      vi.spyOn(process.stderr, 'write').mockImplementation(capture);
      vi.spyOn(process.stdout, 'write').mockImplementation(capture);
      vi.spyOn(console, 'error').mockImplementation(capture);
      vi.spyOn(console, 'log').mockImplementation(capture);
      const cwd = mkdtempSync(join(tmpdir(), 'destructive-dry-run-'));

      const result = await chainOf(path)
        .at(-1)
        ?.action?.({
          args: [],
          flags: { _: [], apply: true, dryRun: true, 'dry-run': true },
          cwd,
          interactive: false,
        });
      vi.restoreAllMocks();

      expect(result).toMatchObject({ success: false, exitCode: 1 });
      expect(printed.join('')).toContain('not both');
    },
  );

  it('tolerates the defaults a parent command adds', () => {
    const chain = chainOf('init upgrade');
    const parser = new CommandParser({ allowUnknownFlags: true });
    parser.registerCommand(chain[0]);
    // A flag between `init` and `upgrade` makes the parser apply init's defaults.
    const parsed = parser.parse(['init', '--verbose', 'upgrade']);
    expect(
      destructiveFlagErrors(chain, parsed.flags, parsed.positional, parser.getGlobalOptions()),
    ).toEqual([]);
  });
});

describe('the CLI refuses before acting', () => {
  let cwd: string;
  let printed: string[];

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'destructive-flags-'));
    printed = [];
    const capture = (chunk: unknown) => {
      printed.push(String(chunk));
      return true;
    };
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code}`);
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const run = (...argv: string[]) => new CLI({ interactive: false }).run([...argv, '--no-update']);

  it('org delete --dry-run keeps the org', async () => {
    mkdirSync(join(cwd, '.monomind', 'orgs'), { recursive: true });
    const config = join(cwd, '.monomind', 'orgs', 'fx.json');
    writeFileSync(config, '{"name":"fx","roles":[]}');

    await expect(run('org', 'delete', 'fx', '--yes', '--dry-run')).rejects.toThrow(
      'process.exit:1',
    );

    expect(existsSync(config)).toBe(true);
    expect(printed.join('')).toContain('has no --dry-run');
  });

  it('security scan reads --path, the spelling the edit hook suggests', async () => {
    await expect(run('security', 'scan', '--path', 'no-such-dir')).rejects.toThrow(
      'process.exit:1',
    );

    expect(printed.join('')).toContain('does not exist');
    expect(printed.join('')).toContain('no-such-dir');
  });

  it('an alias of a destructive command is checked too', async () => {
    mkdirSync(join(cwd, '.monomind', 'taskdev'), { recursive: true });
    const stale = join(cwd, '.monomind', 'taskdev', 'old.txt');
    writeFileSync(stale, 'x');

    await expect(run('clean', '--scratch', '--force', '--dryrun')).rejects.toThrow(
      'process.exit:1',
    );

    expect(existsSync(stale)).toBe(true);
    expect(printed.join('')).toContain('--dryrun');
  });
});
