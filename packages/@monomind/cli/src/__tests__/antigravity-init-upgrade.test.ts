import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateGeminiMd, generateGeminiRulesMd } from '../init/geminimd-generator.js';
import { DEFAULT_INIT_OPTIONS, detectPlatform, type InitResult } from '../init/types.js';
import { executeUpgrade } from '../init/upgrade.js';
import { writeGeminiFiles } from '../init/write-antigravity.js';
import { effectiveRoleRuntime, resolveRoleRunner } from '../orgrt/runner-resolve.js';
import { ProviderSchema } from '../orgrt/types.js';

function freshResult(): InitResult {
  return {
    success: true,
    platform: detectPlatform(),
    created: { directories: [], files: [] },
    updated: [],
    skipped: [],
    removed: [],
    errors: [],
    summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
  };
}

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'monomind-agy-init-'));
}

const LEGACY_RULES_235 = `# Monomind Workflow Rules for Antigravity

## Knowledge Graph (Monograph)

- Use \`mcp__monomind__monograph_impact\` for callers and tests to run; grep is fine for locating text.
- \`mcp__monomind__monograph_brief\` with a task description gives the entry points to start from.

## Memory

- \`mcp__monomind__memory_kg_search\` recalls decisions and facts from earlier sessions.
- After a helpful search, send the result IDs to \`mcp__monomind__memory_feedback\`.
- At session end, distill durable insights with \`mcp__monomind__memory_kg_ingest\`.

## Mesh

- Other agents on this host can message this one: call \`mesh_inbox\` at the start of each task; \`mesh_who\` lists them, \`mesh_send\` answers.

## Documents (Second Brain)

- User specs, handbooks, and notes are indexed locally.
- Use \`mcp__monomind__knowledge_search\` to retrieve them semantically.
- Results labeled \`[global]\` come from the user's personal cross-project brain.

## Statusline

- The Monomind status bar renders at the bottom of the agy chat window.
- It is driven by \`.gemini/helpers/statusline.sh\` → \`.gemini/helpers/statusline.cjs\`.
- Run \`node .gemini/helpers/statusline.cjs\` to see it in the terminal.
`;

describe('Antigravity init writers', () => {
  it('writes rules to .agents/rules/monomind.md with required YAML frontmatter and does not write .gemini/rules or .gemini/settings.json', async () => {
    const dir = makeTempDir();
    const options = {
      ...DEFAULT_INIT_OPTIONS,
      targetDir: dir,
      components: { ...DEFAULT_INIT_OPTIONS.components, helpers: true, antigravity: true },
    };

    await writeGeminiFiles(dir, options, freshResult());

    const rulesPath = join(dir, '.agents', 'rules', 'monomind.md');
    expect(existsSync(rulesPath)).toBe(true);
    const rules = readFileSync(rulesPath, 'utf-8');
    expect(rules).toMatch(/^---\r?\ntrigger:\s*always_on\r?\n/);
    expect(rules).toContain('description:');

    expect(existsSync(join(dir, '.gemini', 'rules', 'monomind.md'))).toBe(false);
    expect(existsSync(join(dir, '.gemini', 'settings.json'))).toBe(false);
    expect(existsSync(join(dir, '.gemini', 'helpers', 'statusline.sh'))).toBe(true);

    const geminiMd = readFileSync(join(dir, 'GEMINI.md'), 'utf-8');
    expect(geminiMd).toContain('.agents/rules/monomind.md');
    expect(geminiMd).not.toContain('.gemini/rules/monomind.md');
    expect(geminiMd).toContain('~/.gemini/antigravity-cli/settings.json');
  });

  it('generateGeminiRulesMd starts with valid always_on frontmatter', () => {
    const content = generateGeminiRulesMd(DEFAULT_INIT_OPTIONS);
    expect(content).toMatch(/^---\ntrigger: always_on\ndescription: .+\n---\n/);
  });

  it('generateGeminiMd references .agents/rules/monomind.md and user-level agy settings', () => {
    const md = generateGeminiMd(DEFAULT_INIT_OPTIONS);
    expect(md).toContain('.agents/rules/monomind.md');
    expect(md).not.toContain('.gemini/rules/monomind.md');
    expect(md).toContain('~/.gemini/antigravity-cli/settings.json');
  });

  it('generateGeminiMd recommends non-Claude org role config without deprecated gemini/openai provider kinds', () => {
    const md = generateGeminiMd(DEFAULT_INIT_OPTIONS);
    expect(md).not.toMatch(/"kind"\s*:\s*"(gemini|openai)"/);
    expect(md).toContain('"runtime": "antigravity"');

    const jsonBlocks = [...md.matchAll(/```json\r?\n([\s\S]*?)```/g)].map((m) =>
      JSON.parse(m[1].trim()),
    );
    const providerSnippet = jsonBlocks.find(
      (b): b is { provider: Record<string, unknown> } =>
        !!b && typeof b === 'object' && 'provider' in b,
    );
    expect(providerSnippet, 'expected a JSON snippet with a provider key').toBeDefined();
    const parsedProvider = ProviderSchema.parse(providerSnippet!.provider);
    expect(parsedProvider.kind).toBe('vercel-api-key');
    expect(parsedProvider.vendor).toBe('google');
    expect(parsedProvider.apiKeyEnv).toBe('GOOGLE_GENERATIVE_AI_API_KEY');
    expect(effectiveRoleRuntime(undefined, undefined, parsedProvider.kind)).not.toBe('claude');
    expect(
      resolveRoleRunner(undefined, undefined, parsedProvider.kind, undefined, parsedProvider),
    ).toBeDefined();
  });

  it('repository GEMINI.md only points to files that exist in the repo and that init creates for users', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
    const geminiMd = readFileSync(join(repoRoot, 'GEMINI.md'), 'utf-8');

    // Collect repo-relative paths pointed to by GEMINI.md (skip ~/... and "(not project `.gemini/settings.json`)").
    const pointedPaths = new Set<string>();
    for (const line of geminiMd.split(/\r?\n/)) {
      for (const m of line.matchAll(/(?:^|[\s`('"])(\.[a-z0-9_-]+\/[a-z0-9_./-]+)/gi)) {
        const rel = m[1];
        if (line.includes(`not project \`${rel}\``)) continue;
        pointedPaths.add(rel);
      }
    }

    expect(pointedPaths.size).toBeGreaterThanOrEqual(3);
    expect(pointedPaths.has('.agents/rules/monomind.md')).toBe(true);
    expect(pointedPaths.has('.gemini/helpers/statusline.sh')).toBe(true);
    expect(pointedPaths.has('.gemini/helpers/statusline.cjs')).toBe(true);

    // Every pointed file must exist in this repository.
    for (const rel of pointedPaths) {
      expect(existsSync(join(repoRoot, rel)), `missing in repo: ${rel}`).toBe(true);
    }

    // Every pointed file must also be created by init (`writeGeminiFiles`) for users.
    const dir = makeTempDir();
    const options = {
      ...DEFAULT_INIT_OPTIONS,
      targetDir: dir,
      sourceBaseDir: repoRoot,
      components: { ...DEFAULT_INIT_OPTIONS.components, helpers: false, antigravity: true },
    };
    await writeGeminiFiles(dir, options, freshResult());
    for (const rel of pointedPaths) {
      expect(existsSync(join(dir, rel)), `not created by init: ${rel}`).toBe(true);
    }
  });
});

describe('Antigravity init upgrade repair', () => {
  it('migrates unmodified legacy .gemini/rules/monomind.md to .agents/rules/monomind.md and removes monomind-only .gemini/settings.json', async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, '.gemini', 'rules'), { recursive: true });
    writeFileSync(join(dir, '.gemini', 'rules', 'monomind.md'), LEGACY_RULES_235);
    writeFileSync(
      join(dir, '.gemini', 'settings.json'),
      JSON.stringify(
        { statusLine: { type: 'command', command: '.gemini/helpers/statusline.sh' } },
        null,
        2,
      ),
    );
    writeFileSync(
      join(dir, 'GEMINI.md'),
      [
        '# My Project Notes',
        '',
        '<!-- monomind-block:gemini-md -->',
        '# Monomind for Antigravity (agy) — v2.35.1',
        '',
        'Behavioral rules live in `.gemini/rules/monomind.md` and apply to every task.',
        '<!-- /monomind-block:gemini-md -->',
        '',
      ].join('\n'),
    );

    const res = await executeUpgrade(dir, false);
    expect(res.success).toBe(true);
    expect(existsSync(join(dir, '.gemini', 'rules', 'monomind.md'))).toBe(false);
    expect(existsSync(join(dir, '.gemini', 'rules'))).toBe(false);
    expect(existsSync(join(dir, '.agents', 'rules', 'monomind.md'))).toBe(true);
    expect(readFileSync(join(dir, '.agents', 'rules', 'monomind.md'), 'utf-8')).toMatch(
      /^---\ntrigger: always_on\n/,
    );
    expect(existsSync(join(dir, '.gemini', 'settings.json'))).toBe(false);

    const geminiMd = readFileSync(join(dir, 'GEMINI.md'), 'utf-8');
    expect(geminiMd).toContain('# My Project Notes');
    expect(geminiMd).toContain('.agents/rules/monomind.md');
    expect(geminiMd).not.toContain('.gemini/rules/monomind.md');
  });

  it('removes only monomind statusLine from .gemini/settings.json when user keys are present', async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, '.gemini'), { recursive: true });
    writeFileSync(
      join(dir, '.gemini', 'settings.json'),
      JSON.stringify(
        {
          theme: 'solarized',
          mcpServers: { custom: { command: 'my-server' } },
          statusLine: { type: 'command', command: '.gemini/helpers/statusline.sh' },
        },
        null,
        2,
      ),
    );

    const res = await executeUpgrade(dir, false);
    expect(res.success).toBe(true);
    expect(existsSync(join(dir, '.gemini', 'settings.json'))).toBe(true);
    const after = JSON.parse(readFileSync(join(dir, '.gemini', 'settings.json'), 'utf-8'));
    expect(after.statusLine).toBeUndefined();
    expect(after.theme).toBe('solarized');
    expect(after.mcpServers).toEqual({ custom: { command: 'my-server' } });
  });

  it('preserves user-owned .gemini/settings.json statusLine and user-edited .gemini/rules/monomind.md, writes .agents/rules/monomind.md with a pointer, and warns once', async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, '.gemini', 'rules'), { recursive: true });
    const customRules = '# My Custom Rules\nNever deploy on Fridays.\n';
    writeFileSync(join(dir, '.gemini', 'rules', 'monomind.md'), customRules);
    const customSettings = {
      statusLine: { type: 'command', command: './scripts/my-statusline.sh' },
    };
    writeFileSync(join(dir, '.gemini', 'settings.json'), JSON.stringify(customSettings, null, 2));

    const res = await executeUpgrade(dir, false);
    expect(res.success).toBe(true);
    expect(readFileSync(join(dir, '.gemini', 'rules', 'monomind.md'), 'utf-8')).toBe(customRules);
    expect(JSON.parse(readFileSync(join(dir, '.gemini', 'settings.json'), 'utf-8'))).toEqual(
      customSettings,
    );
    const newRulesPath = join(dir, '.agents', 'rules', 'monomind.md');
    expect(existsSync(newRulesPath)).toBe(true);
    const newRules = readFileSync(newRulesPath, 'utf-8');
    expect(newRules).toMatch(/^---\ntrigger: always_on\n/);
    expect(newRules).toContain('.gemini/rules/monomind.md');
    expect(res.warnings?.filter((w) => w.includes('.gemini/rules/monomind.md'))).toHaveLength(1);

    // Second upgrade is idempotent and does not repeat the warning.
    const second = await executeUpgrade(dir, false);
    expect(second.success).toBe(true);
    expect(readFileSync(join(dir, '.gemini', 'rules', 'monomind.md'), 'utf-8')).toBe(customRules);
    expect(readFileSync(newRulesPath, 'utf-8')).toBe(newRules);
    expect(second.warnings?.filter((w) => w.includes('.gemini/rules/monomind.md')) ?? []).toEqual(
      [],
    );
  });
});
