/**
 * Skill-derived MCP tool provider: exposes every non-write tool declared by a
 * role's skills even when the parent sets MONOMIND_MCP_TOOLSETS, drops write
 * tools and unknown registry names so `mcp start --tools` never exits on them,
 * warns on unknown names in `org validate`, and inherits MONOMIND_MCP_READ_ONLY.
 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { validateAction } from '../../src/commands/org-observe.js';
import { getToolMetadata } from '../../src/mcp-client.js';
import { LEAN_ADVERTISED_TOOLS } from '../../src/mcp-client-roster.js';
import {
  listSkills,
  resolveEffectiveToolProviders,
  SKILL_READ_ONLY_TOOLS,
  skillToolProvider,
  skillTools,
} from '../../src/orgrt/skill-library.js';
import { ToolProviderHub } from '../../src/orgrt/tool-providers.js';
import type { CommandContext } from '../../src/types.js';

const scratch = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

let home: string;
let root: string;

beforeEach(() => {
  home = scratch('stp-home-');
  root = scratch('stp-root-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  vi.stubEnv('XDG_DATA_HOME', join(home, '.local', 'share'));
  vi.stubEnv('XDG_CACHE_HOME', join(home, '.cache'));
  vi.stubEnv('XDG_STATE_HOME', join(home, '.local', 'state'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function writeSkill(name: string, tools: string[]): void {
  const dir = join(root, '.monomind', 'org-skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: test skill ${name}\ntools: [${tools.join(', ')}]\n---\nBody.\n`,
  );
}

describe('skillToolProvider MCP server', () => {
  it(
    'lists every bundled skill tool minus write tools even with MONOMIND_MCP_TOOLSETS=memory in parent',
    async () => {
      vi.stubEnv('MONOMIND_MCP_TOOLSETS', 'memory');
      vi.stubEnv('MONOMIND_MCP_READ_ONLY', undefined);

      const bundledWithTools = listSkills().filter((s) => s.tools.length > 0);
      const skillNames = bundledWithTools.map((s) => s.name);
      const declared = skillTools(skillNames);
      const excluded = declared.filter((t) => !SKILL_READ_ONLY_TOOLS.has(t));
      const expected = declared.filter((t) => SKILL_READ_ONLY_TOOLS.has(t));

      expect(excluded).toEqual(['monodesign_fix']);
      expect(expected).toContain('monodesign_detect');
      expect(expected).toContain('monodesign_palette');
      expect(expected).toContain('monograph_suggest');
      expect(expected).toContain('monograph_neighbors');

      const [provider] = await resolveEffectiveToolProviders({ skills: skillNames });
      expect(provider).toBeDefined();
      expect(provider.env).toEqual({ MONOMIND_MCP_TOOLSETS: '' });
      expect(provider.args).toContain('--tools');

      const hub = new ToolProviderHub();
      try {
        const listed = await hub.listTools(
          provider,
          { org: 'test-org', run: 'r1', role: 'dev', root },
          root,
        );
        expect(listed.map((t) => t.name).sort()).toEqual(expected);
      } finally {
        hub.closeAll();
      }
    },
    30_000,
  );

  it(
    'drops unknown tool names so the server starts cleanly, and org validate warns on them',
    async () => {
      vi.stubEnv('MONOMIND_MCP_TOOLSETS', 'memory');
      writeSkill('zz-mixed', ['monograph_query', 'monograph_does_not_exist', 'bogus_nope']);

      const [provider] = await resolveEffectiveToolProviders({ skills: ['zz-mixed'] }, root);
      expect(provider?.allow).toEqual(['monograph_query']);
      expect(provider?.args.slice(-2)).toEqual(['--tools', 'monograph_query']);

      const hub = new ToolProviderHub();
      try {
        const listed = await hub.listTools(
          provider!,
          { org: 'test-org', run: 'r1', role: 'dev', root },
          root,
        );
        expect(listed.map((t) => t.name)).toEqual(['monograph_query']);
      } finally {
        hub.closeAll();
      }

      // org validate warns about the unknown tool names without failing validation.
      const orgsDir = join(root, '.monomind', 'orgs');
      mkdirSync(orgsDir, { recursive: true });
      writeFileSync(
        join(orgsDir, 'demo.json'),
        JSON.stringify({
          name: 'demo',
          goal: 'test unknown skill tools warning',
          roles: [
            {
              id: 'boss',
              type: 'boss',
              skills: ['zz-mixed'],
            },
          ],
        }),
      );
      const logs: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...a) => {
        logs.push(a.map(String).join(' '));
      });
      const res = await validateAction({
        args: ['demo'],
        flags: { _: [] },
        cwd: root,
        interactive: false,
      } as CommandContext);
      expect(res.success).toBe(true);
      const out = logs.join('\n');
      expect(out).toContain('monograph_does_not_exist');
      expect(out).toContain('bogus_nope');
    },
    30_000,
  );

  it(
    'fails closed on mutating tools declared by a custom skill (github, config, session, system, monograph_build, memory)',
    async () => {
      const mutating = [
        'github_pr_manage',
        'github_issue_track',
        'config_set',
        'config_import',
        'config_reset',
        'session_save',
        'session_delete',
        'system_reset',
        'monograph_build',
        'monodesign_fix',
        'memory_feedback',
        'memory_pattern-store',
        'terminal_execute',
      ];
      writeSkill('zz-mutating-only', mutating);
      expect(skillToolProvider({ skills: ['zz-mutating-only'] }, root)).toBeUndefined();
      expect(await resolveEffectiveToolProviders({ skills: ['zz-mutating-only'] }, root)).toEqual(
        [],
      );

      writeSkill('zz-read-and-write', [...mutating, 'monograph_query', 'knowledge_search']);
      const [provider] = await resolveEffectiveToolProviders(
        { skills: ['zz-read-and-write'] },
        root,
      );
      expect(provider?.allow).toEqual(['knowledge_search', 'monograph_query']);

      for (const name of SKILL_READ_ONLY_TOOLS) {
        const meta = await getToolMetadata(name);
        if (meta) expect(meta.annotations?.readOnlyHint, name).toBe(true);
      }
    },
    30_000,
  );

  it(
    'allows only read-only bundled skill tools and read-only default-listed tools, refusing monograph_staleness and monograph_dead_code',
    async () => {
      const bundledDeclared = skillTools(listSkills().map((s) => s.name));
      const candidates = new Set([...bundledDeclared, ...LEAN_ADVERTISED_TOOLS]);
      const expected: string[] = [];
      for (const name of candidates) {
        if (name === 'monodesign_fix') continue;
        const meta = await getToolMetadata(name);
        if (meta?.annotations?.readOnlyHint === true) expected.push(name);
      }
      expected.sort();

      expect([...SKILL_READ_ONLY_TOOLS].sort()).toEqual(expected);

      for (const refused of ['monograph_staleness', 'monograph_dead_code']) {
        expect(SKILL_READ_ONLY_TOOLS.has(refused)).toBe(false);
      }
      writeSkill('zz-refused', ['monograph_staleness', 'monograph_dead_code']);
      expect(skillToolProvider({ skills: ['zz-refused'] }, root)).toBeUndefined();
      expect(await resolveEffectiveToolProviders({ skills: ['zz-refused'] }, root)).toEqual([]);
    },
    30_000,
  );

  it(
    'leaves MONOMIND_MCP_READ_ONLY inherited from the parent environment',
    async () => {
      vi.stubEnv('MONOMIND_MCP_TOOLSETS', '');
      vi.stubEnv('MONOMIND_MCP_READ_ONLY', '1');
      writeSkill('zz-ro', ['monograph_query', 'monodesign_palette', 'memory_feedback']);

      const provider = skillToolProvider({ skills: ['zz-ro'] }, root);
      expect(provider).toBeDefined();
      expect(provider!.allow).toEqual(['monodesign_palette', 'monograph_query']);
      expect(provider!.env).not.toHaveProperty('MONOMIND_MCP_READ_ONLY');

      const hub = new ToolProviderHub();
      try {
        const listed = await hub.listTools(
          provider!,
          { org: 'test-org', run: 'r1', role: 'dev', root },
          root,
        );
        expect(listed.map((t) => t.name).sort()).toEqual(['monodesign_palette', 'monograph_query']);
      } finally {
        hub.closeAll();
      }
    },
    30_000,
  );
});
