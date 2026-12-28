/**
 * What `init` and `init upgrade` print is what they wrote: hooks, `.mcp.json`
 * and CLAUDE.md of a project that already has its own, and upgrade's list of
 * updated files. A CLAUDE.md holds one monomind block, not two.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initCommand } from '../commands/init.js';
import { integrationRows } from '../commands/init-integrations.js';
import { VERSION } from '../index.js';
import { executeInit } from '../init/executor.js';
import { DEFAULT_INIT_OPTIONS } from '../init/types.js';
import { executeUpgrade } from '../init/upgrade.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const USER_SETTINGS = {
  hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] },
};
const USER_MCP = '{ "mcpServers": { "my-server": { "command": "my-server-bin" } } }';
const SHORT_BLOCK = [
  '<!-- monomind:start instructions:claude -->',
  '# Monomind',
  '',
  'If MCP is unavailable, run `npx -y --package=@monoes/monomindcli@0.0.1 monomind doctor`.',
  '<!-- monomind:end instructions:claude -->',
  '',
].join('\n');
const RULES = '# My project rules\n\nnever use tabs.\n';

let dir: string;
const at = (rel: string) => join(dir, rel);
const read = (rel: string) => readFileSync(at(rel), 'utf8');
function put(rel: string, content: string): void {
  mkdirSync(dirname(at(rel)), { recursive: true });
  writeFileSync(at(rel), content);
}
const options = () => ({
  ...DEFAULT_INIT_OPTIONS,
  targetDir: dir,
  deferDoctor: true,
  initMemory: false,
});
const monomindBlocks = (text: string) =>
  text.match(/<!-- (?:monomind:start \S+|monomind-block:claude-md) -->/g) ?? [];

async function upgradeOutput(flags: Record<string, unknown> = {}): Promise<string> {
  const lines: string[] = [];
  const spies = (['writeln', 'printWarning', 'printInfo', 'printSuccess', 'printBox'] as const).map(
    (m) =>
      vi.spyOn(output, m).mockImplementation(((a?: string, b?: string) => {
        lines.push([a, b].filter(Boolean).join('\n'));
      }) as never),
  );
  try {
    const upgrade = initCommand.subcommands!.find((c) => c.name === 'upgrade')!;
    await upgrade.action!({
      args: [],
      flags: { _: [], ...flags },
      cwd: dir,
      interactive: false,
    } as CommandContext);
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return lines.join('\n');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-init-report-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('init over existing files', () => {
  it('counts the hooks it really registered: all on a new project', async () => {
    const result = await executeInit(options());
    expect(result.summary.hooksEnabled).toBe(5);
    expect(result.warnings?.join('\n') ?? '').not.toContain('hooks were not added');
  });

  it('counts none and says how to add them when settings.json has its own', async () => {
    put('.claude/settings.json', JSON.stringify(USER_SETTINGS));
    const result = await executeInit(options());
    expect(result.summary.hooksEnabled).toBe(0);
    const warnings = result.warnings?.join('\n');
    expect(warnings).toContain('hooks were not added');
    expect(warnings).toContain('monomind init upgrade --settings');
    expect(JSON.parse(read('.claude/settings.json')).hooks).toEqual(USER_SETTINGS.hooks);
  });

  it('says an .mcp.json without monomind was left unchanged', async () => {
    put('.mcp.json', USER_MCP);
    const result = await executeInit(options());
    expect(read('.mcp.json')).toBe(USER_MCP);
    expect(result.warnings?.join('\n')).toMatch(
      /\.mcp\.json.*no monomind server.*claude mcp add -s project/,
    );
    expect(integrationRows(options()).join('\n')).toMatch(/MCP:\s+\.mcp\.json left unchanged/);
  });

  it('describes a kept CLAUDE.md as such', async () => {
    put('CLAUDE.md', RULES);
    put('.claude/settings.json', JSON.stringify(USER_SETTINGS));
    await executeInit({ ...options(), selectedPlatforms: ['claude'] });
    const rows = integrationRows(options()).join('\n');
    expect(rows).toMatch(/CLAUDE\.md:\s+your file kept/);
    expect(rows).toMatch(/Settings:.*hooks not added/);
  });

  it('describes what a new project got', async () => {
    await executeInit(options());
    const rows = integrationRows(options()).join('\n');
    expect(rows).toContain('CLAUDE.md:   Swarm guidance & configuration');
    expect(rows).toContain('Settings:    .claude/settings.json');
    expect(rows).toContain('MCP:         .mcp.json');
    expect(rows).not.toContain('unchanged');
  });

  it('does not rewrite, or report, a settings.json it changes nothing in', async () => {
    await executeInit(options());
    const before = read('.claude/settings.json');
    const result = await executeInit(options());
    expect(read('.claude/settings.json')).toBe(before);
    expect(result.skipped).toContain('.claude/settings.json');
  });
});

describe('init upgrade and CLAUDE.md', () => {
  it('refreshes the short block a CLAUDE.md already has, adding no second one', async () => {
    put('CLAUDE.md', `${RULES}${SHORT_BLOCK}`);
    const result = await executeUpgrade(dir);
    const text = read('CLAUDE.md');
    expect(monomindBlocks(text)).toEqual(['<!-- monomind:start instructions:claude -->']);
    expect(text).toContain(`@monoes/monomindcli@${VERSION} monomind doctor`);
    expect(text.startsWith(RULES)).toBe(true);
    expect(result.updated).toContain('CLAUDE.md');
    expect((await executeUpgrade(dir)).updated).not.toContain('CLAUDE.md');
  });

  it('leaves one block where an earlier upgrade wrote two', async () => {
    put('CLAUDE.md', RULES);
    await executeUpgrade(dir);
    put('CLAUDE.md', `${SHORT_BLOCK}${read('CLAUDE.md')}`);
    await executeUpgrade(dir);
    expect(monomindBlocks(read('CLAUDE.md'))).toEqual(['<!-- monomind-block:claude-md -->']);
    expect(read('CLAUDE.md')).toContain('never use tabs.');
  });
});

describe('init upgrade reports what it wrote', () => {
  it('lists nothing unchanged and no removal that did not happen', async () => {
    await executeInit(options());
    await executeUpgrade(dir, true);
    const result = await executeUpgrade(dir, true);
    expect(result.updated.filter((f) => f.startsWith('.claude/helpers/'))).toEqual([
      '.claude/helpers/skill-registry.json',
    ]);
    expect(result.updated).not.toContain('.claude/settings.json');
    expect(result.settingsUpdated).toEqual([]);
  });

  it('keeps an empty TeammateIdle event untouched and reports only removed monomind hooks', async () => {
    put(
      '.claude/settings.json',
      JSON.stringify({
        hooks: {
          TeammateIdle: [],
        },
      }),
    );
    const result = await executeUpgrade(dir, true);
    const after = JSON.parse(read('.claude/settings.json'));
    expect(after.hooks.TeammateIdle).toEqual([]);
    const report = result.settingsUpdated?.join('\n') ?? '';
    expect(report).not.toContain('TeammateIdle');
    expect(report).not.toContain('TaskCompleted');
  });

  it('keeps user TaskCompleted hooks unchanged while removing and reporting monomind entries', async () => {
    const userHook = { type: 'command', command: 'echo user-task-done' };
    const monomindHook = {
      type: 'command',
      command: 'node .claude/helpers/hook-handler.cjs task-completed',
    };
    put(
      '.claude/settings.json',
      JSON.stringify({
        hooks: {
          TaskCompleted: [{ hooks: [userHook, monomindHook] }],
          TeammateIdle: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node .claude/helpers/hook-handler.cjs teammate-idle',
                },
              ],
            },
          ],
        },
      }),
    );
    const result = await executeUpgrade(dir, true);
    const after = JSON.parse(read('.claude/settings.json'));
    expect(after.hooks.TaskCompleted).toEqual([{ hooks: [userHook] }]);
    expect(after.hooks.TeammateIdle).toBeUndefined();
    const report = result.settingsUpdated?.join('\n') ?? '';
    expect(report).toContain('hooks.TaskCompleted: hook-handler.cjs task-completed');
    expect(report).toContain('hooks.TeammateIdle: hook-handler.cjs teammate-idle');
    expect(report).not.toContain('user-task-done');
    expect(report).not.toContain('not a valid Claude Code hook');
  });

  it('leaves a user-only TaskCompleted hook untouched and unreported', async () => {
    const userHook = { type: 'command', command: 'echo mine-only' };
    put(
      '.claude/settings.json',
      JSON.stringify({
        hooks: {
          TaskCompleted: [{ hooks: [userHook] }],
        },
      }),
    );
    const result = await executeUpgrade(dir, true);
    const after = JSON.parse(read('.claude/settings.json'));
    expect(after.hooks.TaskCompleted).toEqual([{ hooks: [userHook] }]);
    const report = result.settingsUpdated?.join('\n') ?? '';
    expect(report).not.toContain('TaskCompleted');
  });

  it('preserves user helper files in .claude/helpers/ and chained commands while removing older-form monomind hooks', async () => {
    const homeHelper = {
      type: 'command',
      command: 'node "$HOME/.claude/helpers/my-notify.cjs"',
    };
    const projectUserHelper = {
      type: 'command',
      command: 'node .claude/helpers/my-notify.cjs',
    };
    const chainedHook = {
      type: 'command',
      command:
        'echo a && sh -c \'p="$CLAUDE_PROJECT_DIR"; [ -d "$p/.claude/helpers" ] || p="$PWD"; while [ ! -d "$p/.claude/helpers" ] && [ "$p" != "/" ]; do p=$(dirname "$p"); done; exec node "$p/.claude/helpers/hook-handler.cjs" post-task\'',
    };
    const olderMonomindTaskHook = {
      type: 'command',
      command:
        'sh -c \'p="$CLAUDE_PROJECT_DIR"; [ -d "$p/.claude/helpers" ] || p="$PWD"; while [ ! -d "$p/.claude/helpers" ] && [ "$p" != "/" ]; do p=$(dirname "$p"); done; exec node "$p/.claude/helpers/hook-handler.cjs" task-completed\'',
    };
    put(
      '.claude/settings.json',
      JSON.stringify({
        hooks: {
          TaskCompleted: [
            {
              hooks: [homeHelper, projectUserHelper, chainedHook, olderMonomindTaskHook],
            },
          ],
        },
      }),
    );
    const result = await executeUpgrade(dir, true);
    const after = JSON.parse(read('.claude/settings.json'));
    expect(after.hooks.TaskCompleted).toEqual([
      { hooks: [homeHelper, projectUserHelper, chainedHook] },
    ]);
    const report = result.settingsUpdated?.join('\n') ?? '';
    expect(report).toContain('hooks.TaskCompleted: hook-handler.cjs task-completed');
    expect(report).not.toContain('my-notify.cjs');
    expect(report).not.toContain('hooks.TaskCompleted: hook-handler.cjs post-task');
  });

  it('does not announce a statusline update when yours was kept', async () => {
    await executeInit(options());
    put('.claude/helpers/statusline.cjs', '// mine\n');
    const out = await upgradeOutput();
    expect(out).not.toContain('statusline helper has been updated');
    expect(out).toContain('.claude/helpers/statusline.cjs');
  });
});
