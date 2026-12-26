/**
 * Hook commands on a machine where the host has no `node` on PATH: every hook
 * looks for the node recorded in `~/.monomind/node-path`; without one, the two
 * gate hooks block (exit 2, with the fix) and every other hook exits 0 quietly.
 * The commands are run for real, through sh and zsh, with spaces in paths.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { generateCodexHooksConfig } from '../src/init/codex-generator.js';
import {
  generateHooksConfig,
  generateStatusLineConfig,
} from '../src/init/settings-generator-hooks.js';
import { DEFAULT_INIT_OPTIONS } from '../src/init/types.js';

type Groups = Record<string, { matcher?: string; hooks: { command: string }[] }[]>;

const hooks = generateHooksConfig({ ...DEFAULT_INIT_OPTIONS.hooks, stop: true }) as Groups;
const all = Object.entries(hooks).flatMap(([event, groups]) =>
  groups.flatMap((g) => g.hooks.map((h) => ({ event, command: h.command }))),
);
all.push({
  event: 'statusLine',
  command: (generateStatusLineConfig(DEFAULT_INIT_OPTIONS) as { command: string }).command,
});
const isGate = (command: string) => /hook-handler\.cjs" pre-(bash|write)'$/.test(command);
const gates = all.filter((h) => isGate(h.command));
const others = all.filter((h) => !isGate(h.command));

/** Name, outer shell, its flags, and the `sh` the hook command itself starts. */
const SHELLS = [
  ['sh', '/bin/sh', ['-c'], '/bin/sh'],
  ['zsh', '/bin/zsh', ['-f', '-c'], '/bin/sh'],
  ['dash', '/bin/dash', ['-c'], '/bin/dash'],
] as const;

let root: string;
let project: string;
/** PATH with only what the commands need besides node. */
const toolBinFor = (sh: string) => join(root, `tools ${sh.split('/').pop()}`);
/** A node binary under a path with spaces. */
let spacedNode: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'hook node fallback-'));
  project = join(root, 'my project');
  const helpers = join(project, '.claude', 'helpers');
  mkdirSync(join(helpers, 'handlers'), { recursive: true });
  // Every helper a hook runs: prints what it was asked and exits 7.
  const stub = 'process.stdout.write("RAN " + process.argv.slice(2).join(" ")); process.exit(7);';
  for (const { command } of all) {
    const script = /\.claude\/helpers\/([\w./-]+\.cjs)/.exec(command)![1];
    writeFileSync(join(helpers, script), stub);
  }
  mkdirSync(join(project, '.codex', 'hooks'), { recursive: true });
  writeFileSync(join(project, '.codex', 'hooks', 'monomind-hook.cjs'), stub);
  for (const [, , , sh] of SHELLS) {
    if (!existsSync(sh) || existsSync(toolBinFor(sh))) continue;
    mkdirSync(toolBinFor(sh));
    symlinkSync(sh, join(toolBinFor(sh), 'sh'));
    symlinkSync('/usr/bin/dirname', join(toolBinFor(sh), 'dirname'));
  }
  spacedNode = join(root, 'Node Install', 'node');
  mkdirSync(join(root, 'Node Install'));
  symlinkSync(process.execPath, spacedNode);
});

/** A fresh HOME, with `~/.monomind/node-path` holding `recorded` if given. */
function home(recorded?: string): string {
  const dir = mkdtempSync(join(root, 'home '));
  if (recorded !== undefined) {
    mkdirSync(join(dir, '.monomind'));
    writeFileSync(join(dir, '.monomind', 'node-path'), recorded);
  }
  return dir;
}

function run(
  shell: (typeof SHELLS)[number],
  command: string,
  HOME: string,
  PATH = toolBinFor(shell[3]),
) {
  // The system install places the lookup also tries, whatever this machine has.
  const isolated = command.replace(
    '/opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node',
    '/absent/node',
  );
  return spawnSync(shell[1], [...shell[2], isolated], {
    cwd: project,
    env: { HOME, PATH, CLAUDE_PROJECT_DIR: project, MONOMIND_KG_NUDGE: 'true' },
    encoding: 'utf-8',
    input: '{}',
    timeout: 10_000,
  });
}

it('covers both gate hooks and the others', () => {
  expect(gates).toHaveLength(2);
  expect(others.length).toBeGreaterThan(10);
});

describe.each(SHELLS.filter(([, path]) => existsSync(path)))('through %s', (...shell) => {
  it('gate hooks fail closed and say how to fix it, with no node and no record', () => {
    for (const { command } of gates) {
      const r = run(shell, command, home());
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('BLOCKED');
      expect(r.stderr).toContain('node -p process.execPath > ~/.monomind/node-path');
      expect(r.stdout).toBe('');
    }
  });

  it('every other hook stays quiet and does not block, with no node and no record', () => {
    for (const { event, command } of others) {
      const r = run(shell, command, home());
      expect([event, command, r.status, r.stdout, r.stderr]).toEqual([event, command, 0, '', '']);
    }
  });

  it('runs every hook with the recorded node when PATH has none', () => {
    const HOME = home(`${spacedNode}\n`);
    for (const { command } of all) {
      const r = run(shell, command, HOME);
      expect([command, r.status, r.stdout.startsWith('RAN')]).toEqual([command, 7, true]);
    }
  });

  it('skips a stale recorded path for the next line, and reads an unterminated one', () => {
    const HOME = home(`${join(root, 'gone', 'node')}\n${spacedNode}`);
    for (const { command } of gates) expect(run(shell, command, HOME).status).toBe(7);
  });

  it('treats a stale or relative recorded path as no node at all', () => {
    for (const recorded of [`${join(root, 'gone', 'node')}\n`, `${root}\n`, '../node\n']) {
      for (const { command } of gates) expect(run(shell, command, home(recorded)).status).toBe(2);
      expect(run(shell, others[0].command, home(recorded)).status).toBe(0);
    }
  });

  it('prefers the node on PATH', () => {
    const PATH = `${toolBinFor(shell[3])}:${join(root, 'Node Install')}`;
    const r = run(shell, gates[0].command, home('/nowhere/node\n'), PATH);
    expect(r.status).toBe(7);
  });
});

describe('codex hook commands', () => {
  const toml = generateCodexHooksConfig();
  const blocks = toml.split(/^\[\[hooks\.(?=\w+\]\])/m).slice(1);
  const commandOf = (block: string) => JSON.parse(/^command = (.*)$/m.exec(block)![1]) as string;
  const pre = blocks.find((b) => b.startsWith('PreToolUse]]'))!;
  const rest = blocks.filter((b) => !b.startsWith('PreToolUse]]'));

  it.each(SHELLS.filter(([, path]) => existsSync(path)))(
    'fail closed on PreToolUse only (%s)',
    (...shell) => {
      expect(rest).toHaveLength(4);
      const blocked = run(shell, commandOf(pre), home());
      expect(blocked.status).toBe(2);
      expect(blocked.stderr).toContain('BLOCKED');
      for (const block of rest) {
        const r = run(shell, commandOf(block), home());
        expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
      }
      for (const block of blocks)
        expect(run(shell, commandOf(block), home(`${spacedNode}\n`)).status).toBe(7);
    },
  );

  it('gates only shell and write tools, so reading is never blocked', () => {
    const matcher = new RegExp(JSON.parse(/^matcher = (.*)$/m.exec(pre)![1]));
    for (const tool of ['Bash', 'shell_command', 'exec_command', 'apply_patch', 'Write', 'Edit'])
      expect(tool).toMatch(matcher);
    for (const tool of ['read_file', 'grep', 'Read', 'mcp__monomind__monograph_query'])
      expect(tool).not.toMatch(matcher);
  });

  it('keeps the Windows command as it was', () => {
    for (const block of blocks)
      expect(block).toContain('command_windows = "node .codex\\\\\\\\hooks\\\\\\\\monomind-hook.cjs"');
  });
});

it('the recorded path is read from the operator home, never the project', () => {
  for (const { command } of all) {
    expect(command).toContain('"$HOME/.monomind/node-path"');
    expect(command).not.toContain('$p/.monomind');
  }
});
