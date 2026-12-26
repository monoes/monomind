/**
 * Guard for `scripts/build-claude-plugin.mjs` and the committed `plugins/`
 * Claude-format plugin + marketplace output.
 *
 * Fails when the committed `plugins/` directory drifts from `.claude/`,
 * `packages/@monomind/cli/src/init/packs.ts`, or `package.json`, or when
 * generation stops being reproducible.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ASYNC_HOOKS } from '../../packages/@monomind/cli/src/init/async-hooks.js';
import { generateHooksConfig } from '../../packages/@monomind/cli/src/init/settings-generator-hooks.js';
import { DEFAULT_INIT_OPTIONS } from '../../packages/@monomind/cli/src/init/types.js';
import {
  checkPlugin,
  diffPlugin,
  planPlugin,
  writePlugin,
} from '../../scripts/build-claude-plugin.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function makeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'build-claude-plugin-'));
  created.push(root);
  write(
    root,
    'package.json',
    JSON.stringify(
      {
        name: 'monomind',
        version: '2.33.0',
        homepage: 'https://github.com/monoes/monomind#readme',
        repository: { type: 'git', url: 'git+https://github.com/monoes/monomind.git' },
        author: {
          name: 'nokhodian',
          email: 'nokhodian@gmail.com',
          url: 'https://github.com/nokhodian',
        },
        license: 'Apache-2.0',
      },
      null,
      2,
    ),
  );
  write(
    root,
    'packages/@monomind/cli/src/init/packs.ts',
    `export const CORE_PACK = {
  name: 'core',
  skills: [
    'mastermind-plan',
    'mastermind-protocol',
  ],
  commands: [
    'mastermind.md',
    'mastermind/plan.md',
    'mastermind/help.md',
    'memory',
  ],
  agents: [
    'core',
    'engineering/engineering-security-engineer.md',
  ],
};\n`,
  );
  const asyncHooks = 'packages/@monomind/cli/src/init/async-hooks.ts';
  write(root, asyncHooks, readFileSync(join(REPO_ROOT, asyncHooks), 'utf8'));
  write(root, '.claude/skills/mastermind-plan/SKILL.md', '---\nname: mastermind-plan\n---\nPlan\n');
  write(
    root,
    '.claude/skills/mastermind-protocol/SKILL.md',
    '---\nname: mastermind-protocol\n---\nProto\n',
  );
  write(root, '.claude/skills/mastermind-protocol/ref.md', 'ref\n');
  write(root, '.claude/skills/not-in-core/SKILL.md', 'excluded\n');
  write(root, '.claude/commands/mastermind.md', '---\ndescription: root\n---\n');
  write(root, '.claude/commands/mastermind/plan.md', '---\ndescription: plan\n---\n');
  write(root, '.claude/commands/mastermind/help.md', '---\ndescription: help\n---\n');
  write(root, '.claude/commands/memory/memory-search.md', '---\ndescription: search\n---\n');
  write(root, '.claude/commands/memory/README.md', 'doc excluded\n');
  write(root, '.claude/commands/memory/_shared.md', 'shared excluded\n');
  write(root, '.claude/agents/core/coder.md', '---\nname: coder\n---\n');
  write(root, '.claude/agents/core/old.md', '---\nname: old\ndeprecated: true\n---\n');
  write(
    root,
    '.claude/agents/engineering/engineering-security-engineer.md',
    '---\nname: sec\n---\n',
  );
  write(root, '.claude/helpers/hook-handler.cjs', '// hook\n');
  write(root, '.claude/helpers/handlers/capture-handler.cjs', '// capture\n');
  write(root, '.claude/helpers/pre-commit', '# git hook excluded\n');
  write(root, '.claude/helpers/post-commit', '# git hook excluded\n');
  return root;
}

type HookBlock = Record<string, { hooks: { command: string; async?: boolean }[] }[]>;

/** `<event>:<subcommand or helper file>` of every async hook, once each. */
function asyncIds(hooks: HookBlock): string[] {
  const ids = Object.entries(hooks).flatMap(([event, groups]) =>
    groups
      .flatMap((g) => g.hooks)
      .filter((h) => h.async === true)
      .map((h) => {
        const [, file, sub] = h.command.match(/([\w-]+\.cjs)"?'?\s*([\w-]*)/) ?? [];
        return `${event}:${sub || file}`;
      }),
  );
  return [...new Set(ids)].sort();
}

describe('build-claude-plugin', () => {
  it('emits Claude-format plugin.json, marketplace.json, hooks, MCP, skills, commands, agents and helpers', () => {
    const root = makeFixture();
    const wanted = planPlugin({ root });
    writePlugin({ outRoot: root, wanted });

    const pluginJson = JSON.parse(
      readFileSync(join(root, 'plugins/mastermind/.claude-plugin/plugin.json'), 'utf8'),
    );
    expect(pluginJson.name).toBe('mastermind');
    expect(pluginJson.version).toBe('2.33.0');
    // hooks/hooks.json is loaded automatically; naming it again loads it twice
    expect(pluginJson.hooks).toBeUndefined();
    expect(pluginJson.mcpServers).toBe('./.mcp.json');

    const marketplaceJson = JSON.parse(
      readFileSync(join(root, '.claude-plugin/marketplace.json'), 'utf8'),
    );
    expect(marketplaceJson.name).toBe('monomind');
    expect(marketplaceJson.plugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'mastermind',
          source: './plugins/mastermind',
          version: '2.33.0',
        }),
      ]),
    );

    // /mastermind:* command names preserved by flattening commands/mastermind/*.md -> commands/*.md
    expect(existsSync(join(root, 'plugins/mastermind/commands/plan.md'))).toBe(true);
    expect(existsSync(join(root, 'plugins/mastermind/commands/help.md'))).toBe(true);
    expect(existsSync(join(root, 'plugins/mastermind/commands/mastermind/plan.md'))).toBe(false);
    expect(existsSync(join(root, 'plugins/mastermind/commands/memory/memory-search.md'))).toBe(
      true,
    );
    expect(existsSync(join(root, 'plugins/mastermind/commands/memory/README.md'))).toBe(false);
    expect(existsSync(join(root, 'plugins/mastermind/commands/memory/_shared.md'))).toBe(false);

    // Core skills & agents included, non-core & deprecated excluded.
    // Agent markdown files are flattened directly under agents/*.md so Claude Code's
    // default plugin discovery (`claude plugin details`) picks them up without
    // subdirectory prefixes.
    expect(existsSync(join(root, 'plugins/mastermind/skills/mastermind-plan/SKILL.md'))).toBe(true);
    expect(existsSync(join(root, 'plugins/mastermind/skills/mastermind-protocol/ref.md'))).toBe(
      true,
    );
    expect(existsSync(join(root, 'plugins/mastermind/skills/not-in-core/SKILL.md'))).toBe(false);
    expect(existsSync(join(root, 'plugins/mastermind/agents/coder.md'))).toBe(true);
    expect(existsSync(join(root, 'plugins/mastermind/agents/core/coder.md'))).toBe(false);
    expect(existsSync(join(root, 'plugins/mastermind/agents/old.md'))).toBe(false);
    expect(existsSync(join(root, 'plugins/mastermind/agents/core/old.md'))).toBe(false);
    expect(
      existsSync(join(root, 'plugins/mastermind/agents/engineering-security-engineer.md')),
    ).toBe(true);
    expect(
      existsSync(
        join(root, 'plugins/mastermind/agents/engineering/engineering-security-engineer.md'),
      ),
    ).toBe(false);

    // Shipped helpers included, git hooks excluded
    expect(existsSync(join(root, 'plugins/mastermind/helpers/hook-handler.cjs'))).toBe(true);
    expect(existsSync(join(root, 'plugins/mastermind/helpers/handlers/capture-handler.cjs'))).toBe(
      true,
    );
    expect(existsSync(join(root, 'plugins/mastermind/helpers/pre-commit'))).toBe(false);

    // Hooks use ${CLAUDE_PLUGIN_ROOT}
    const hooksJson = JSON.parse(
      readFileSync(join(root, 'plugins/mastermind/hooks/hooks.json'), 'utf8'),
    );
    expect(hooksJson.hooks.PreToolUse).toBeDefined();
    expect(JSON.stringify(hooksJson)).toContain('$CLAUDE_PLUGIN_ROOT/helpers/hook-handler.cjs');

    // MCP config pins @monoes/monomindcli to package.json version
    const mcpJson = JSON.parse(readFileSync(join(root, 'plugins/mastermind/.mcp.json'), 'utf8'));
    expect(mcpJson.mcpServers.monomind.command).toBe('npx');
    expect(mcpJson.mcpServers.monomind.args).toEqual([
      '-y',
      '--package=@monoes/monomindcli@2.33.0',
      'monomind',
      'mcp',
      'start',
    ]);
  });

  it('marks async exactly the hooks init marks async, from one shared list', () => {
    const root = makeFixture();
    const planned = planPlugin({ root }).get('plugins/mastermind/hooks/hooks.json') as string;
    const plugin = asyncIds(JSON.parse(planned).hooks);
    const init = asyncIds(generateHooksConfig(DEFAULT_INIT_OPTIONS.hooks) as HookBlock);
    expect(plugin).toEqual([...ASYNC_HOOKS].sort());
    expect(plugin).toEqual(init);
  });

  it('finds node the way init hooks do, and only the two gates block without it', () => {
    const planned = planPlugin({ root: makeFixture() });
    const { hooks } = JSON.parse(planned.get('plugins/mastermind/hooks/hooks.json') as string);
    const commands = Object.values(hooks as HookBlock).flatMap((groups) =>
      groups.flatMap((g) => g.hooks.map((h) => h.command)),
    );
    for (const command of commands) {
      expect(command).toContain('"$HOME/.monomind/node-path"');
      expect(command).toContain('exec "$n" "$CLAUDE_PLUGIN_ROOT/helpers/');
    }
    const gates = commands.filter((c) => c.includes('exit 2'));
    expect(gates.map((c) => c.split('" ').at(-1))).toEqual(["pre-bash'", "pre-write'"]);
  });

  it('detects drift when a generated file is modified or a stale file is added', () => {
    const root = makeFixture();
    const wanted = planPlugin({ root });
    writePlugin({ outRoot: root, wanted });
    expect(diffPlugin({ outRoot: root, wanted })).toEqual({
      missing: [],
      diverged: [],
      stale: [],
    });

    write(root, 'plugins/mastermind/commands/plan.md', 'hand-edited\n');
    write(root, 'plugins/mastermind/commands/extra.md', 'stale\n');
    const diff = diffPlugin({ outRoot: root, wanted });
    expect(diff.diverged).toEqual(['plugins/mastermind/commands/plan.md']);
    expect(diff.stale).toEqual(['plugins/mastermind/commands/extra.md']);
  });

  it('places every planned agent markdown file directly under plugins/mastermind/agents/', () => {
    const agentMdPaths = [...planPlugin({ root: REPO_ROOT }).keys()].filter(
      (p) => p.startsWith('plugins/mastermind/agents/') && p.endsWith('.md'),
    );
    expect(agentMdPaths.length).toBeGreaterThan(0);
    for (const p of agentMdPaths) {
      const rel = p.slice('plugins/mastermind/agents/'.length);
      expect(rel).not.toContain('/');
    }
  });

  it('rejects colliding agent markdown basenames when flattening', () => {
    const root = makeFixture();
    write(root, '.claude/agents/engineering/coder.md', '---\nname: dup-coder\n---\n');
    write(
      root,
      'packages/@monomind/cli/src/init/packs.ts',
      `export const CORE_PACK = {
  name: 'core',
  skills: ['mastermind-plan'],
  commands: ['mastermind.md'],
  agents: ['core', 'engineering/coder.md'],
};\n`,
    );
    expect(() => planPlugin({ root })).toThrow(/duplicate agent filename/i);
  });

  it('committed plugins/ directory is up to date and reproducible', () => {
    const result = checkPlugin({ root: REPO_ROOT });
    expect(result.reproducible).toBe(true);
    expect(result.diff).toEqual({ missing: [], diverged: [], stale: [] });
  });

  it('leaves files it does not own under plugins/ alone', () => {
    const root = makeFixture();
    const wanted = planPlugin({ root });
    write(root, 'plugins/other-plugin/keep.md', 'hand written\n');
    expect(writePlugin({ outRoot: root, wanted }).removed).toEqual([]);
    expect(diffPlugin({ outRoot: root, wanted }).stale).toEqual([]);
    expect(existsSync(join(root, 'plugins/other-plugin/keep.md'))).toBe(true);
  });

  it('generates no file that .gitignore would keep out of the repository', () => {
    const files = [...planPlugin({ root: REPO_ROOT }).keys()];
    const res = spawnSync('git', ['check-ignore', '--no-index', '--stdin'], {
      cwd: REPO_ROOT,
      input: files.join('\n'),
      encoding: 'utf8',
    });
    expect(res.stdout.trim()).toBe('');
  });

  it('session start from the plugin copies no helpers into the project', () => {
    const base = mkdtempSync(join(tmpdir(), 'plugin-session-'));
    created.push(base);
    const project = join(base, 'project');
    mkdirSync(project);
    execFileSync('git', ['init', '-q'], { cwd: project });
    const plugin = join(REPO_ROOT, 'plugins/mastermind');
    spawnSync(process.execPath, [join(plugin, 'helpers/hook-handler.cjs'), 'session-restore'], {
      cwd: project,
      input: JSON.stringify({ session_id: 'plugin-test', cwd: project }),
      env: {
        PATH: process.env.PATH,
        HOME: base,
        CLAUDE_PROJECT_DIR: project,
        CLAUDE_PLUGIN_ROOT: plugin,
        MONOMIND_NO_UPDATE_CHECK: '1',
        MONOMIND_GRAPH_AUTOBUILD: '0',
      },
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(existsSync(join(project, '.claude'))).toBe(false);
  }, 40000);
});
