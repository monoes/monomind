import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildContextReport } from '../src/context/report.js';

let dir: string;

const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const mcpJson = (env?: Record<string, string>) =>
  write('.mcp.json', JSON.stringify({ mcpServers: { monomind: { command: 'npx', env } } }));
const claude = async (runHooks = false) => {
  const report = await buildContextReport({
    projectDir: dir,
    hosts: ['claude'],
    user: false,
    prompts: 3,
    runHooks,
  });
  return report.hosts[0];
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-context-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('context report', () => {
  it('counts instructions with their imports, and the listing', async () => {
    write('CLAUDE.md', 'See @docs/more.md but not `@docs/quoted.md`.\n');
    write('docs/more.md', 'x'.repeat(400));
    write('docs/quoted.md', 'y'.repeat(400));
    write('.claude/rules/always.md', 'z'.repeat(40));
    write('.claude/rules/scoped.md', '---\npaths: ["src/**"]\n---\nrule\n');
    write('.claude/skills/a/SKILL.md', '---\nname: a\ndescription: Does a.\n---\n');
    const host = await claude();
    expect(host.sources.instructions.items.map((i) => i.name).sort()).toEqual([
      '.claude/rules/always.md',
      'CLAUDE.md',
      'docs/more.md',
    ]);
    expect(host.sources.listings.tokens).toBe(Math.ceil('- a: Does a.\n'.length / 4));
    expect(host.sources.hookText.note).toContain('--run-hooks');
    expect(host.sessionTokens).toBe(host.sessionStartTokens);
  });

  it('sizes the MCP roster the configured server would advertise', async () => {
    expect((await claude()).sources.mcpSchemas.items).toEqual([]);
    mcpJson();
    const lean = (await claude()).sources.mcpSchemas;
    mcpJson({ MONOMIND_MCP_PROFILE: 'core' });
    const core = (await claude()).sources.mcpSchemas;
    expect(lean.items).toHaveLength(16);
    expect(core.items).toHaveLength(23);
    expect(lean.tokens).toBeLessThan(core.tokens);
  });

  it('reads a Codex server and instruction file', async () => {
    write('AGENTS.md', 'a'.repeat(400));
    write('.codex/config.toml', '[mcp_servers.monomind]\nenv = { MONOMIND_MCP_PROFILE = "core" }\n');
    const report = await buildContextReport({ projectDir: dir, user: false });
    expect(report.hosts.map((h) => h.host)).toEqual(['codex']);
    expect(report.hosts[0].sources.instructions.tokens).toBe(100);
    expect(report.hosts[0].sources.mcpSchemas.items).toHaveLength(23);
  });

  it('reads both .agents/rules and legacy .gemini/rules for Antigravity/Gemini', async () => {
    write('GEMINI.md', 'g'.repeat(40));
    write('.agents/rules/monomind.md', 'a'.repeat(40));
    write('.gemini/rules/legacy.md', 'l'.repeat(40));
    const report = await buildContextReport({ projectDir: dir, hosts: ['gemini'], user: false });
    expect(report.hosts[0].sources.instructions.items.map((i) => i.name).sort()).toEqual([
      '.agents/rules/monomind.md',
      '.gemini/rules/legacy.md',
      'GEMINI.md',
    ]);
  });

  it('measures hook text without changing the project or starting anything', async () => {
    const marker = join(dir, 'spawned');
    write(
      '.claude/helpers/h.cjs',
      `const fs = require('fs');
const what = process.argv[2];
if (what === 'plain') {
  fs.writeFileSync('written-by-hook', '1');
  require('child_process').spawn(process.execPath,
    ['-e', 'require("fs").writeFileSync(${JSON.stringify(marker)}, "1")'], { detached: true }).unref();
  console.log('p'.repeat(399));
}
if (what === 'title') console.log(JSON.stringify({ hookSpecificOutput: { sessionTitle: 't' } }));
if (what === 'recall') console.log('[SECOND_BRAIN] excerpt\\nfrom a note\\n\\nadvice');
`,
    );
    const hook = (what: string) => ({
      hooks: [{ type: 'command', command: `node "$CLAUDE_PROJECT_DIR/.claude/helpers/h.cjs" ${what}` }],
    });
    const settings = JSON.stringify({
      hooks: { SessionStart: [hook('plain'), hook('title')], UserPromptSubmit: [hook('recall')] },
    });
    write('.claude/settings.json', settings);

    const host = await claude(true);

    expect(host.sources.hookText.tokens).toBe(100);
    expect(host.sources.hookText.perPrompt).toBeGreaterThan(0);
    expect(host.sources.memory.perPrompt).toBe(Math.ceil('[SECOND_BRAIN] excerpt\nfrom a note'.length / 4));
    expect(host.sessionTokens).toBe(host.sessionStartTokens + 3 * host.perPromptTokens);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(readdirSync(dir).sort()).toEqual(['.claude']);
    expect(readFileSync(join(dir, '.claude/settings.json'), 'utf8')).toBe(settings);
  });
});
