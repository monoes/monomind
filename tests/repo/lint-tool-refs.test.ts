/**
 * scripts/lint-tool-refs.mjs (GH #421) fails when shipped markdown names an
 * `mcp__monomind__<tool>` the MCP server never registers, when the guidance
 * catalog lists a tool or command that does not exist, or when an agent
 * definition tells the model to run a `monomind <cmd>` the CLI does not have.
 * Every such reference costs the model a failed call. Needs the built CLI.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkToolCall,
  extractToolCalls,
  extractToolRefs,
  loadMcpToolNames,
  toolResolves,
} from '../../scripts/lint-tool-refs.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'lint-tool-refs.mjs');

describe('lint-tool-refs', () => {
  it('extracts tool names, including prefix wildcards', () => {
    const md = [
      'Call `mcp__monomind__memory_pattern-store` then',
      'mcp__monomind__monograph_*` and mcp__monomind__hooks_pre-task({ x })',
    ].join('\n');
    expect(extractToolRefs(md)).toEqual([
      { name: 'memory_pattern-store', line: 1 },
      { name: 'monograph_*', line: 2 },
      { name: 'hooks_pre-task', line: 2 },
    ]);
  });

  it('resolves against the full MCP registry, not just the advertised core roster', async () => {
    const tools = await loadMcpToolNames(REPO_ROOT);
    expect(toolResolves('browser_open', tools)).toBe(true); // non-core category
    expect(toolResolves('monoswarm_init', tools)).toBe(false); // removed in 2.22.0 (#418)
    expect(toolResolves('memory_hierarchical-store', tools)).toBe(true);
    expect(toolResolves('monograph_*', tools)).toBe(true);
    expect(toolResolves('swarm_init', tools)).toBe(false);
    expect(toolResolves('memory_usage', tools)).toBe(false);
    expect(toolResolves('hooks_pre_task', tools)).toBe(false); // real name is hooks_pre-task
    expect(toolResolves('nothing_*', tools)).toBe(false);
  });

  it('fails on an unknown `monomind <cmd>` in an agent definition (no allowlist)', () => {
    // Fixture root: the real built CLI (symlinked) plus one agent that names an
    // invented command. The lint resolves everything against process.cwd().
    const root = mkdtempSync(join(tmpdir(), 'mm-toolrefs-'));
    try {
      const cliDir = join(root, 'packages', '@monomind', 'cli');
      mkdirSync(cliDir, { recursive: true });
      symlinkSync(join(REPO_ROOT, 'packages', '@monomind', 'cli', 'dist'), join(cliDir, 'dist'));
      const agentDir = join(root, '.claude', 'agents', 'github');
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        join(agentDir, 'bad-agent.md'),
        '---\nname: bad-agent\n---\n\n```bash\nnpx monomind github pr-init 123\nnpx monomind memory store -k a --value b\n```\n',
      );

      const run = spawnSync('node', [SCRIPT], { cwd: root, encoding: 'utf8' });
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(
        /\.claude\/agents\/github\/bad-agent\.md: 'monomind github pr-init' — 'monomind github' is not a command of the built CLI/,
      );
      expect(run.stderr).not.toMatch(/memory store/); // a real command still resolves
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe('tool-call arguments', () => {
    const schemas = new Map<string, unknown>([
      [
        'agent_spawn',
        {
          type: 'object',
          properties: { agentType: {}, agentId: {}, config: {} },
          required: ['agentType'],
        },
      ],
      ['agent_list', { type: 'object', properties: { status: {} } }],
    ]);
    const check = (md: string) =>
      extractToolCalls(md, schemas).map((c) => ({
        name: c.name,
        line: c.line,
        keys: c.keys,
        problems: checkToolCall(c, schemas.get(c.name)),
      }));

    it('reports an unknown key and a missing required key', () => {
      const [call] = check('mcp__monomind__agent_spawn { type: "reviewer", name: "R" }');
      expect(call.keys).toEqual(['type', 'name']);
      expect(call.problems).toEqual([
        "missing required argument 'agentType'",
        "unknown argument 'type' (schema has: agentType, agentId, config)",
        "unknown argument 'name' (schema has: agentType, agentId, config)",
      ]);
    });

    it('passes a correct call: multi-line, nested values, quoted keys, comments, trailing comma', () => {
      const md = [
        'text',
        'await agent_spawn({',
        '  "agentType": "coder", // the type',
        "  config: { nested: { name: 'x, y' }, list: [1, { type: 2 }] },",
        '  agentId: `id-${n}`,',
        '})',
        'and agent_list {}',
      ].join('\n');
      expect(check(md)).toEqual([
        { name: 'agent_spawn', line: 2, keys: ['agentType', 'config', 'agentId'], problems: [] },
        { name: 'agent_list', line: 7, keys: [], problems: [] },
      ]);
    });

    it('a `...` placeholder skips the required check but still flags unknown keys', () => {
      expect(check('agent_spawn({ ... })')[0].problems).toEqual([]);
      expect(check('agent_spawn({ verbose: true, ... })')[0].problems).toEqual([
        "unknown argument 'verbose' (schema has: agentType, agentId, config)",
      ]);
    });

    it('skips an unparseable call instead of crashing', () => {
      const calls = check('agent_spawn { don\'t know }\nagent_spawn { agentType: "x"');
      expect(calls.map((c) => c.keys)).toEqual([null, null]);
      expect(calls.flatMap((c) => c.problems)).toEqual([]);
    });

    it('ignores names that only contain a tool name, and non-literal arguments', () => {
      expect(check('my_agent_spawn { type: 1 } and agent_spawn(opts)')).toEqual([]);
    });

    it('fails the lint on a wrong argument in a shipped skill', () => {
      const root = mkdtempSync(join(tmpdir(), 'mm-toolargs-'));
      try {
        const cliDir = join(root, 'packages', '@monomind', 'cli');
        mkdirSync(cliDir, { recursive: true });
        symlinkSync(join(REPO_ROOT, 'packages', '@monomind', 'cli', 'dist'), join(cliDir, 'dist'));
        const skillDir = join(root, '.claude', 'skills', 'bad');
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(
          join(skillDir, 'SKILL.md'),
          '```js\nmcp__monomind__agent_status({ id: "a-1" })\nmcp__monomind__agent_status({ agentId: "a-1" })\n```\n',
        );

        const run = spawnSync('node', [SCRIPT], { cwd: root, encoding: 'utf8' });
        expect(run.status).toBe(1);
        expect(run.stderr).toMatch(
          /\.claude\/skills\/bad\/SKILL\.md:2: agent_status — missing required argument 'agentId'/,
        );
        expect(run.stderr).toMatch(/SKILL\.md:2: agent_status — unknown argument 'id'/);
        expect(run.stderr).not.toMatch(/SKILL\.md:3:/); // the correct call passes
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it('passes on the repo', () => {
    const run = spawnSync('node', [SCRIPT], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.stdout).toMatch(/Tool\/command reference lint passed/);
    expect(run.status).toBe(0);
  });
});
