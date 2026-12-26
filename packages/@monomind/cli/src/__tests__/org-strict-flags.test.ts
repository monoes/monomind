// `org run <org> --dryrun` started a real, billable run: the parser accepts
// unknown flags. The org commands that start or resume work or approve actions
// refuse what they do not declare, before their action runs. The actions are
// fakes here: nothing in this file starts a run.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const acted = vi.hoisted((): string[] => []);
const fake = vi.hoisted(() => (name: string) => async () => {
  acted.push(name);
  return { success: true };
});

vi.mock('../commands/org-run.js', () => ({ runAction: fake('run') }));
vi.mock('../commands/org-serve.js', () => ({
  serveAction: fake('serve'),
  supervisorAction: fake('supervisor'),
}));
vi.mock('../commands/org-lifecycle.js', async (original) => ({
  ...(await original<object>()),
  resumeAction: fake('resume'),
}));
vi.mock('../commands/org-manage.js', async (original) => ({
  ...(await original<object>()),
  testLoopAction: fake('test-loop'),
}));
vi.mock('../commands/org-observe.js', async (original) => ({
  ...(await original<object>()),
  resumeFromAction: fake('resume-from'),
  approveAction: fake('approve'),
  denyAction: fake('deny'),
  answerAction: fake('answer'),
  gateResolveAction: fake('gate'),
}));

import { CLI } from '../cli-app.js';
import { orgCommand } from '../commands/org.js';
import { DESTRUCTIVE_COMMANDS, destructiveFlagErrors } from '../destructive-flags.js';
import { CommandParser } from '../parser.js';
import { mkdtempSync } from './tmp-track.js';

const GUARDED = [
  'run',
  'resume',
  'resume-from',
  'serve',
  'supervisor',
  'test-loop',
  'approve',
  'deny',
  'answer',
  'gate-approve',
  'gate-reject',
];

const child = (name: string) => {
  const found = orgCommand.subcommands?.find((c) => c.name === name);
  if (!found) throw new Error(`no such command: org ${name}`);
  return found;
};

/** Parse argv as the CLI does, then run the strict-flag check. */
function parse(...argv: string[]) {
  const chain = [orgCommand, child(argv[0])];
  const parser = new CommandParser({ allowUnknownFlags: true });
  parser.registerCommand(orgCommand);
  const parsed = parser.parse(['org', ...argv]);
  const errors = destructiveFlagErrors(
    chain,
    parsed.flags,
    parsed.positional,
    parser.getGlobalOptions(),
  );
  return { errors: [...errors, ...parser.validateFlags(parsed.flags, chain[1])], ...parsed };
}

describe('org commands that start work or approve actions', () => {
  it.each(GUARDED)('org %s is on the strict-flag list and refuses an unknown flag', (name) => {
    expect(DESTRUCTIVE_COMMANDS.has(`org ${name}`)).toBe(true);
    expect(parse(name, 'o', '--frobnicate').errors.join()).toContain('--frobnicate');
  });

  it.each([
    ['run', 'o', '--dryrun'],
    // Read as flags, not as the task: the run would have had no task.
    ['run', 'o', '--task', '- fix the build'],
    ['run', 'o', '--dry-run=yes'],
    ['run', 'o', '—dry-run'],
    ['serve', '--dry-run'],
    ['resume', 'o', '--dry-run'],
    ['supervisor', '--instal'],
    ['supervisor', '--install=yes'],
    ['test-loop', '--time', '1'],
    ['test-loop', '--dryrun'],
    ['resume-from', 'o', '--dry-run'],
    ['approve', 'o', 'lead', 'Bash', '--requests', 'apr-1'],
    ['deny', 'o', 'lead', 'Bash', '--reasons', 'no'],
    ['answer', 'o', 'q-1', 'yes', '--dry-run'],
    ['gate-approve', 'o', 'gate-1', '--bye', 'me'],
    ['gate-reject', 'o', 'gate-1', '-y'],
  ])('refuses org %s %s %s', (...argv) => {
    expect(parse(...argv).errors.join()).toContain('Nothing was changed');
  });

  // Every spelling the docs, skills, help texts and scripts of this repo use.
  it.each([
    ['run', 'o'],
    ['run', 'o', '--task', 'weekly report'],
    ['run', 'o', '--task=weekly report', '--resume'],
    ['run', 'o', '--task=- fix the build', '--no-cross-process'],
    ['run', 'o', '--cross-process', 'false'],
    ['run', 'o', '--dry-run'],
    ['run', 'o', '--dry-run=true', '--format', 'json'],
    ['run', 'o', '--budget-usd', '5'],
    ['run', 'o', '--yes', '--auto-approve', 'Bash,WebFetch,WebSearch,org_complete'],
    ['run', 'o', '--task', 'weekly report', '-y', '--auto-approve', 'org_complete'],
    ['run', 'o', '--claude-path', '/usr/bin/claude', '--allow-unconfined'],
    ['run', 'o', '--claude-path=bundled', '--verbose', '-Q', '--no-color', '--no-update'],
    ['serve'],
    ['serve', '--no-cross-process', '--claude-path', 'bundled', '--allow-unconfined'],
    ['serve', '--format', 'json'],
    ['resume', 'o'],
    ['resume-from', 'o'],
    ['supervisor'],
    ['supervisor', '--format', 'launchd', '--install'],
    ['supervisor', '--format=systemd'],
    ['test-loop'],
    ['test-loop', '-n', '5'],
    ['test-loop', '--times', '3', '--scenario', 'smoke.json'],
    ['test-loop', '--n', '2'],
    ['approve', 'o', 'coder', 'Bash'],
    ['approve', 'o', 'coder', 'Bash', '--request', 'apr-1', '--by', 'alice', '--format', 'json'],
    ['deny', 'o', 'coder', 'Bash', '--request=apr-1', '--by=alice', '--format=json'],
    ['deny', 'o', 'coder', 'Bash', '--reason', 'use the staging URL'],
    ['approve', 'o', 'coder', 'Bash', '--reason=checked'],
    ['answer', 'o', 'q-1', 'yes, ship it'],
    ['answer', 'o', 'q-1', 'yes', '--by', 'alice', '--format', 'json'],
    ['answer', 'o', 'q-1', '--', '--force is fine'],
    ['gate-approve', 'o', 'gate-1', 'ship it', '--by', 'alice', '--format', 'json'],
    ['gate-reject', 'o', 'gate-1', 'not ready', '--by', 'alice'],
  ])('accepts org %s %s', (...argv) => {
    expect(parse(...argv).errors).toEqual([]);
  });

  it('keeps what an accepted invocation says', () => {
    const run = parse('run', 'o', '--dry-run', '-y', '--budget-usd', '5', '--no-cross-process');
    expect(run.flags).toMatchObject({ dryRun: true, yes: true, budgetUsd: 5, crossProcess: false });
    expect(parse('answer', 'o', 'q-1', '--', '--force is fine').positional).toContain(
      '--force is fine',
    );
  });

  it('reads the iteration count however test-loop spells it', () => {
    expect(parse('test-loop', '-n', '7').flags.times).toBe(7);
    expect(parse('test-loop', '--times=7').flags.times).toBe(7);
    // `--n` is read by the action too; it must not be dropped by the check.
    expect(parse('test-loop', '--n', '7').flags.n).toBe(7);
  });

  it.each(GUARDED)('accepts every option org %s declares', (name) => {
    const argv = (child(name).options ?? []).map((o) =>
      o.type === 'boolean' ? `--${o.name}` : `--${o.name}=1`,
    );
    expect(parse(name, 'o', ...argv).errors).toEqual([]);
  });
});

describe('flags the repository writes after these commands', () => {
  const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
  const PLACES = [
    'README.md',
    'doc/commands',
    'doc/concepts',
    'doc/getting-started.md',
    '.claude/skills',
    '.claude/commands',
    '.claude/helpers',
    'config/orgs',
    'scripts',
    'tests/eval/org/smoke/run-trial.sh',
    'tests/eval/org/trials/run-trial.sh',
    'packages/@monomind/cli/src/commands',
    'packages/@monomind/cli/src/orgrt',
  ];
  const files = (path: string): string[] => {
    const entries = (() => {
      try {
        return readdirSync(path, { withFileTypes: true });
      } catch {
        return null;
      }
    })();
    if (!entries) return [path];
    return entries.flatMap((e) => files(join(path, e.name)));
  };
  const INVOCATION = new RegExp(`\\borg (${GUARDED.join('|')})(?![\\w-])([^\`|;&)\\n]*)`, 'g');
  const FLAG = /(?<=^|[\s[{+(])--?[A-Za-z][\w-]*/g;

  it('are all declared', () => {
    let seen = 0;
    const undeclared: string[] = [];
    const global = new CommandParser().getGlobalOptions();
    for (const file of PLACES.flatMap((p) => files(join(repo, p)))) {
      for (const [, name, rest] of readFileSync(file, 'utf8').matchAll(INVOCATION)) {
        const options = [...global, ...(child(name).options ?? [])];
        const known = new Set(
          options.flatMap((o) => [
            `--${o.name}`,
            ...(o.short ? [`-${o.short}`] : []),
            ...(o.type === 'boolean' ? [`--no-${o.name}`] : []),
          ]),
        );
        for (const [flag] of rest.matchAll(FLAG)) {
          seen++;
          if (!known.has(flag)) undeclared.push(`${file.slice(repo.length)}: org ${name} ${flag}`);
        }
      }
    }
    expect(undeclared).toEqual([]);
    expect(seen).toBeGreaterThan(40);
  });

  it('includes the examples of each command', () => {
    for (const name of GUARDED) {
      for (const example of child(name).examples ?? []) {
        const words = example.command.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
        const argv = words.slice(2).map((w) => w.replace(/^(['"])(.*)\1$/, '$2'));
        expect(parse(...argv).errors, example.command).toEqual([]);
      }
    }
  });
});

describe('the CLI refuses before acting', () => {
  let printed: string[];

  beforeEach(() => {
    acted.length = 0;
    printed = [];
    const cwd = mkdtempSync(join(tmpdir(), 'org-strict-flags-'));
    mkdirSync(join(cwd, '.monomind', 'orgs'), { recursive: true });
    writeFileSync(join(cwd, '.monomind', 'orgs', 'fx.json'), '{"name":"fx","roles":[]}');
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

  it.each([
    ['org', 'run', 'fx', '--dryrun'],
    ['org', 'serve', '--dryrun'],
    ['org', 'resume', 'fx', '--dryrun'],
    ['org', 'supervisor', '--install', '--dryrun'],
    ['org', 'test-loop', '--dryrun'],
    ['org', 'resume-from', 'fx', '--dryrun'],
    ['org', 'approve', 'fx', 'lead', 'Bash', '--dryrun'],
    ['org', 'deny', 'fx', 'lead', 'Bash', '--dryrun'],
    ['org', 'answer', 'fx', 'q-1', 'yes', '--dryrun'],
    ['org', 'gate-approve', 'fx', 'gate-1', '--dryrun'],
    ['org', 'gate-reject', 'fx', 'gate-1', '--dryrun'],
  ])('%s %s %s with a typo runs nothing', async (...argv) => {
    await expect(run(...argv)).rejects.toThrow('process.exit:1');
    expect(acted).toEqual([]);
    expect(printed.join('')).toContain('--dryrun');
  });

  it('runs the action when the flags are the declared ones', async () => {
    await run('org', 'run', 'fx', '--dry-run').catch(() => {});
    expect(acted).toEqual(['run']);
  });
});
