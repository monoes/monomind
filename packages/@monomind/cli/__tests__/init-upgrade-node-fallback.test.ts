/**
 * `init upgrade` moves the hook commands an earlier init wrote to ones that
 * find node outside PATH, keeps the ones the user changed and says so, and
 * init records the node path in the operator's home, never in the project.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initCommand } from '../src/commands/init.js';
import { recordNodePath } from '../src/init/node-resolve.js';
import {
  generateHooksConfig,
  hookHandlerCmd,
} from '../src/init/settings-generator-hooks.js';
import { DEFAULT_INIT_OPTIONS } from '../src/init/types.js';
import { executeUpgrade } from '../src/init/upgrade.js';
import { output } from '../src/output.js';
import { mkdtempSync } from '../src/__tests__/tmp-track.js';

vi.mock('../src/init/init-post-steps.js', () => ({
  initKnowledgeGraph: vi.fn(async () => {}),
  runDoctorFix: vi.fn(async () => {}),
}));

output.setVerbosity('quiet');

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/settings');

let home: string;
let dir: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;

const root = mkdtempSync(join(tmpdir(), 'upgrade-node-'));
beforeEach(() => {
  home = mkdtempSync(join(root, 'home-'));
  dir = mkdtempSync(join(root, 'proj-'));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  if (process.platform === 'win32') process.env.USERPROFILE = home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (process.platform === 'win32') {
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
  }
});

const settingsPath = () => join(dir, '.claude', 'settings.json');
const write = (file: string, content: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};
type Settings = {
  hooks: Record<string, { hooks: { command: string; timeout?: number }[] }[]>;
  statusLine?: { command: string };
};
const settings = (): Settings => JSON.parse(readFileSync(settingsPath(), 'utf-8'));
const commands = () =>
  Object.values(settings().hooks).flatMap((gs) => gs.flatMap((g) => g.hooks.map((h) => h.command)));
const find = (part: string) => commands().filter((c) => c.includes(part));
const recorded = () => readFileSync(join(home, '.monomind', 'node-path'), 'utf-8').split('\n');

const RESOLVE =
  'p="$CLAUDE_PROJECT_DIR"; [ -d "$p/.claude/helpers" ] || p="$PWD"; ' +
  'while [ ! -d "$p/.claude/helpers" ] && [ "$p" != "/" ]; do p=$(dirname "$p"); done;';
const OLD_GATE = `sh -c '${RESOLVE} exec node "$p/.claude/helpers/hook-handler.cjs" pre-bash'`;
const CUSTOM = `sh -c 'MY_FLAG=1 exec node "$p/.claude/helpers/hook-handler.cjs" pre-write' || true`;

describe('init records the node path', () => {
  it('writes the running node to ~/.monomind/node-path, nothing in the project', async () => {
    const res = await initCommand.action!({
      args: [],
      flags: {
        _: [],
        minimal: true,
        'no-graph': true,
        'no-memory': true,
        'no-start-all': true,
        'no-install': true,
        'no-watch': true,
      },
      cwd: dir,
      interactive: false,
    });
    expect(res?.success).toBe(true);
    expect(recorded()[0]).toBe(process.execPath);
    expect(existsSync(join(dir, '.monomind', 'node-path'))).toBe(false);
  }, 60_000);

  it('records no node from the project or from node_modules', () => {
    for (const exec of [join(dir, 'bin', 'node'), join(home, 'node_modules', '.bin', 'node')]) {
      write(exec, '');
      expect(recordNodePath(dir, home, exec)).toBe(false);
    }
    expect(existsSync(join(home, '.monomind'))).toBe(false);
    // The home directory as the project keeps a node installed under it.
    const exec = join(home, 'versions', 'bin', 'node');
    write(exec, '');
    expect(recordNodePath(home, home, exec)).toBe(true);
    expect(recorded()[0]).toBe(exec);
  });
});

describe('init upgrade', () => {
  it('moves the commands an earlier init wrote, without --settings', async () => {
    write(settingsPath(), readFileSync(join(fixture, 'settings-2.16.2.json'), 'utf-8'));
    const res = await executeUpgrade(dir);
    expect(res.success).toBe(true);
    // Including post-bash and others no release writes any more.
    for (const c of commands()) expect(c).toContain('.monomind/node-path');
    expect(find('" pre-bash\'')[0]).toContain('exit 2');
    expect(find('" route\'')[0]).not.toContain('exit 2');
    expect(recorded()[0]).toBe(process.execPath);
    expect(res.updated).toContain('.claude/settings.json');
    // A second run changes no command.
    const once = readFileSync(settingsPath(), 'utf-8');
    await executeUpgrade(dir);
    expect(readFileSync(settingsPath(), 'utf-8')).toBe(once);
  });

  it('moves the older command forms, and gives the Stop hook the current opt-in guard', async () => {
    const hook = (command: string) => ({ type: 'command', command });
    write(
      settingsPath(),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                hook('node "$CLAUDE_PROJECT_DIR/.claude/helpers/hook-handler.cjs" pre-bash'),
              ],
            },
          ],
          SubagentStart: [
            {
              hooks: [
                hook(
                  `node "$(${RESOLVE} echo "$p")/.claude/helpers/handlers/capture-handler.cjs" subagent-start`,
                ),
              ],
            },
          ],
          Stop: [
            {
              hooks: [
                hook(
                  `sh -c '[ "$MONOMIND_KG_NUDGE" = true ] || exit 0; ${RESOLVE} exec node "$p/.claude/helpers/hook-handler.cjs" kg-distill'`,
                ),
              ],
            },
          ],
        },
        statusLine: {
          type: 'command',
          command: `sh -c '${RESOLVE} exec node "$p/.claude/helpers/statusline.cjs"'`,
        },
      }),
    );
    await executeUpgrade(dir);
    for (const c of commands()) expect(c).toContain('.monomind/node-path');
    const stop = find('" kg-distill\'')[0];
    expect(stop).toContain('case "$MONOMIND_KG_NUDGE" in 1|');
    expect(stop).not.toContain('" = true ]');
    expect(settings().statusLine?.command).toContain('.monomind/node-path');
  });

  it('leaves a customised hook as it is and says so', async () => {
    write(
      settingsPath(),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: OLD_GATE, timeout: 99 }] },
            { matcher: 'Write', hooks: [{ type: 'command', command: CUSTOM }] },
          ],
          PostToolUse: [{ hooks: [{ type: 'command', command: './mine.sh' }] }],
        },
      }),
    );
    const res = await executeUpgrade(dir);
    const after = settings().hooks;
    expect(after.PreToolUse[0].hooks[0].command).toContain('.monomind/node-path');
    expect(after.PreToolUse[0].hooks[0].timeout).toBe(99);
    expect(after.PreToolUse[1].hooks[0].command).toBe(CUSTOM);
    expect(after.PostToolUse[0].hooks[0].command).toBe('./mine.sh');
    const warning = res.warnings?.find((w) => w.includes('customised'));
    expect(warning).toContain('PreToolUse: hook-handler.cjs pre-write');
    expect(warning).not.toContain('pre-bash');
    expect(warning).not.toContain('mine.sh');
  });

  const codexConfig = (preCommand: string, stopCommand: string) =>
    [
      'model = "x"',
      '# monomind:start native-hooks',
      '[[hooks.PreToolUse]]',
      'matcher = ".*"',
      '[[hooks.PreToolUse.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(preCommand)}`,
      'command_windows = "node .codex\\\\hooks\\\\monomind-hook.cjs"',
      'timeout = 5',
      '',
      '[[hooks.SessionStart]]',
      '[[hooks.SessionStart.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(stopCommand)}`,
      '# monomind:end native-hooks',
      '',
    ].join('\n');
  const OLD_CODEX = 'node .codex/hooks/monomind-hook.cjs';
  const codexPath = () => join(dir, '.codex', 'config.toml');

  it('moves the Codex hooks an earlier init wrote', async () => {
    write(codexPath(), codexConfig(OLD_CODEX, OLD_CODEX));
    const res = await executeUpgrade(dir);
    const toml = readFileSync(codexPath(), 'utf-8');
    expect(res.updated).toContain('.codex/config.toml');
    expect(toml.match(/\$HOME\/\.monomind\/node-path/g)).toHaveLength(2);
    expect(toml.match(/exit 2/g)).toHaveLength(1);
    expect(toml).not.toContain('matcher = ".*"');
    expect(toml).toContain('model = "x"');
    expect(toml).toContain('command_windows = "node .codex\\\\hooks\\\\monomind-hook.cjs"');
  });

  it('leaves a customised Codex hook and its matcher, and says so', async () => {
    const custom = `MY_FLAG=1 ${OLD_CODEX}`;
    write(codexPath(), codexConfig(custom, OLD_CODEX));
    const res = await executeUpgrade(dir);
    const toml = readFileSync(codexPath(), 'utf-8');
    expect(toml).toContain(custom);
    expect(toml).toContain('matcher = ".*"');
    expect(res.warnings?.find((w) => w.includes('customised'))).toContain('PreToolUse');
  });
});

describe('init upgrade and older commands', () => {
  const hook = (command: string) => ({ type: 'command', command });
  const oldDir = '${CLAUDE_PROJECT_DIR:-.}/.claude/helpers';
  const session = (...list: string[]) => ({ SessionStart: [{ hooks: list.map(hook) }] });
  /** The status line `init upgrade --settings` once filled in. */
  const NODE_E = `node -e "var c=require('child_process'),p=require('path'),r;try{r=c.execSync('git rev-parse --show-toplevel',{encoding:'utf8'}).trim()}catch(e){r=process.cwd()}var s=p.join(r,'.claude/helpers/statusline.cjs');process.argv.splice(1,0,s);require(s)"`;

  it('moves hooks for helpers no release writes any more', async () => {
    write(
      settingsPath(),
      JSON.stringify({
        hooks: session(
          `sh -c 'exec node "${oldDir}/auto-memory-hook.mjs" import'`,
          `sh -c 'exec node "${oldDir}/graphify-freshen.cjs"'`,
          'cmd /c node %CLAUDE_PROJECT_DIR%/.claude/helpers/auto-memory-hook.mjs sync',
        ),
      }),
    );
    await executeUpgrade(dir);
    for (const c of commands()) {
      expect(c).toContain('.monomind/node-path');
      expect(c).toContain('[ -n "$n" ] || exit 0;');
    }
    expect(find('auto-memory-hook.mjs" import\'')).toHaveLength(1);
    expect(find('auto-memory-hook.mjs" sync\'')).toHaveLength(1);
    expect(find('graphify-freshen.cjs"\'')).toHaveLength(1);
  });

  it('moves the node -e status line', async () => {
    write(settingsPath(), JSON.stringify({ hooks: {}, statusLine: hook(NODE_E) }));
    await executeUpgrade(dir);
    expect(settings().statusLine?.command).toContain('.monomind/node-path');
  });

  it('leaves a customised status line and says so', async () => {
    const custom = `MY_FLAG=1 node .claude/helpers/statusline.cjs`;
    write(settingsPath(), JSON.stringify({ hooks: {}, statusLine: hook(custom) }));
    const res = await executeUpgrade(dir);
    expect(settings().statusLine?.command).toBe(custom);
    expect(res.warnings?.find((w) => w.includes('customised'))).toContain(
      'statusLine: statusline.cjs',
    );
  });

  it('still knows the Stop guard of this release after the guard changes', async () => {
    vi.resetModules();
    vi.doMock('../src/init/settings-generator-hooks.js', async (load) => ({
      ...(await load<typeof import('../src/init/settings-generator-hooks.js')>()),
      KG_DISTILL_GUARD: 'case "$MONOMIND_KG_NUDGE" in 1|true) ;; *) exit 0;; esac;',
    }));
    try {
      const later = await import('../src/init/upgrade.js');
      const guard =
        'case "$MONOMIND_KG_NUDGE" in 0|false|off|no) exit 0;; esac; ' +
        '[ -z "$MONOMIND_ORG_ROLE$MONOMIND_ORG_NAME$MONOMIND_SDK_AGENT$MONOMIND_AGENT_EXEC" ] || exit 0;';
      const stop = `sh -c '${guard} ${RESOLVE} exec node "$p/.claude/helpers/hook-handler.cjs" kg-distill'`;
      write(settingsPath(), JSON.stringify({ hooks: { Stop: [{ hooks: [hook(stop)] }] } }));
      await later.executeUpgrade(dir);
      expect(commands()[0]).toContain('.monomind/node-path');
    } finally {
      vi.doUnmock('../src/init/settings-generator-hooks.js');
    }
  });
});

describe('upgrade of the command gate', () => {
  const HOST = 'MONOMIND_HOOK_HOST=claude ';

  it('names the host in the gate command that 2.36.0 wrote, and only there', async () => {
    const current = generateHooksConfig(DEFAULT_INIT_OPTIONS.hooks) as Settings['hooks'];
    const released = JSON.parse(JSON.stringify(current).replaceAll(HOST, '')) as Settings['hooks'];
    write(settingsPath(), JSON.stringify({ hooks: released }));

    const result = await executeUpgrade(dir);

    expect(commands().filter((c) => c.includes(HOST))).toEqual(find('hook-handler.cjs" pre-bash'));
    expect(find('hook-handler.cjs" pre-bash').length).toBeGreaterThan(0);
    expect(result.settingsUpdated?.join('\n')).toContain('the command gate can ask');
    expect(result.settingsUpdated?.join('\n')).not.toContain('now find node');
  }, 60_000);

  it('leaves a gate command the user changed as it is', async () => {
    const custom = hookHandlerCmd('pre-bash').replace(HOST, 'MY_FLAG=1 ');
    write(
      settingsPath(),
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: custom }] }] },
      }),
    );
    await executeUpgrade(dir);
    expect(find('MY_FLAG=1')).toEqual([custom]);
  }, 60_000);
});
