import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildCleanupPlan } from '../commands/cleanup-plan.js';
import { generateCodexAgentsMd } from '../init/codex-generator.js';
import { generateKimiAgentsMd } from '../init/kimi-generator.js';
import { generateAgentsMd } from '../init/opencode-generator.js';
import { DEFAULT_INIT_OPTIONS, detectPlatform, type InitResult } from '../init/types.js';
import { executeUpgrade } from '../init/upgrade.js';
import { generateSharedAgentsMd, writeAgentsMd } from '../init/write-agents.js';
import { writeCodexFiles } from '../init/write-codex.js';
import { writeKimiFiles } from '../init/write-kimicode.js';
import { writeOpencodeFiles } from '../init/write-opencode.js';

// The title line generateAgentsMd() stamps on monomind's own body — counting
// it is how these tests check there is exactly one copy in the file.
const GENERATED_TITLE = '# AGENTS.md — Monomind';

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

// The before-state from GH #278: a Go repo whose AGENTS.md is hand-written
// agent guidance, committed to git, with nothing of monomind's in it.
const HAND_WRITTEN = `# AGENTS.md — mono-agent

Full agent guidance for this repository. Read this before touching anything.

## Build

\`\`\`bash
go build ./...
go test ./...
\`\`\`

## House rules
- Never commit secrets or \`.env\` files.
- Commit messages: conventional style (\`type(scope): description\`).
`;

describe('opencode AGENTS.md block preserves project-owned content (GH #278)', () => {
  let tmp: string;
  let projectDir: string;
  let agentsMdPath: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'monomind-write-opencode-agents-'));
    projectDir = join(tmp, 'project');
    mkdirSync(projectDir, { recursive: true });
    agentsMdPath = join(projectDir, 'AGENTS.md');
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function forceOptions() {
    return {
      ...DEFAULT_INIT_OPTIONS,
      targetDir: projectDir,
      force: true,
      components: { ...DEFAULT_INIT_OPTIONS.components, opencode: true },
    };
  }

  it('keeps a hand-written AGENTS.md verbatim on --force', async () => {
    writeFileSync(agentsMdPath, HAND_WRITTEN);

    await writeAgentsMd(projectDir, forceOptions(), freshResult());

    const after = readFileSync(agentsMdPath, 'utf-8');
    expect(after).toContain('# AGENTS.md — mono-agent');
    expect(after).toContain('Full agent guidance for this repository.');
    expect(after).toContain('go build ./...');
    expect(after).toContain('Never commit secrets or `.env` files.');
    // The whole original file is still there, unmodified, as a prefix.
    expect(after.startsWith(HAND_WRITTEN.trimEnd())).toBe(true);
  });

  it('still writes monomind guidance, confined to its own managed block', async () => {
    writeFileSync(agentsMdPath, HAND_WRITTEN);

    await writeAgentsMd(projectDir, forceOptions(), freshResult());

    const after = readFileSync(agentsMdPath, 'utf-8');
    expect(after).toContain('<!-- monomind-block:agents-md -->');
    expect(after).toContain('<!-- /monomind-block:agents-md -->');
    expect(after).toContain(GENERATED_TITLE);
  });

  it('grows the file instead of replacing it (negative control for the raw overwrite)', async () => {
    writeFileSync(agentsMdPath, HAND_WRITTEN);

    await writeAgentsMd(projectDir, forceOptions(), freshResult());

    const after = readFileSync(agentsMdPath, 'utf-8');
    // The buggy behavior produced exactly generateAgentsMd()'s output.
    expect(after).not.toBe(generateAgentsMd());
    expect(after.length).toBeGreaterThan(HAND_WRITTEN.length);
  });

  it('refreshes the managed block in place on a second --force, without duplicating it', async () => {
    writeFileSync(agentsMdPath, HAND_WRITTEN);
    await writeAgentsMd(projectDir, forceOptions(), freshResult());
    const afterFirst = readFileSync(agentsMdPath, 'utf-8');

    // Make the block look like an older monomind version generated it.
    writeFileSync(
      agentsMdPath,
      afterFirst.replace(
        '## Code navigation — graph first',
        '## STALE SECTION FROM AN OLD VERSION',
      ),
    );

    await writeAgentsMd(projectDir, forceOptions(), freshResult());
    const afterSecond = readFileSync(agentsMdPath, 'utf-8');

    expect(afterSecond).toContain('## Code navigation\n');
    expect(afterSecond).not.toContain('STALE SECTION FROM AN OLD VERSION');
    expect(afterSecond).toContain('Full agent guidance for this repository.');
    expect(afterSecond.split(GENERATED_TITLE).length - 1).toBe(1);
    expect(afterSecond.split('<!-- monomind-block:agents-md -->').length - 1).toBe(1);
    expect(afterSecond).toBe(afterFirst);
  });

  it('migrates an unmarked monomind-generated body in place rather than duplicating it', async () => {
    // What a pre-delimiter release left behind: monomind's own body, unwrapped,
    // under the project's own heading. mergeGeneratedBlock replaces that region
    // (GH #276) instead of appending a second complete copy beside it.
    const preamble = '# AGENTS.md — mono-agent\n\nProject preamble the user wrote.\n\n';
    writeFileSync(agentsMdPath, `${preamble}${generateAgentsMd()}`);

    await writeAgentsMd(projectDir, forceOptions(), freshResult());

    const after = readFileSync(agentsMdPath, 'utf-8');
    expect(after.split(GENERATED_TITLE).length - 1).toBe(1);
    expect(after.split('<!-- monomind-block:agents-md -->').length - 1).toBe(1);
    expect(after).toContain('Project preamble the user wrote.');
  });

  it('does not touch the file without --force when it already exists (regression guard)', async () => {
    writeFileSync(agentsMdPath, HAND_WRITTEN);
    const options = {
      ...DEFAULT_INIT_OPTIONS,
      targetDir: projectDir,
      force: false,
      components: { ...DEFAULT_INIT_OPTIONS.components, opencode: true },
    };

    await writeAgentsMd(projectDir, options, freshResult());

    expect(readFileSync(agentsMdPath, 'utf-8')).toBe(HAND_WRITTEN);
  });

  it('writes a fresh AGENTS.md already wrapped in the managed block', async () => {
    await writeAgentsMd(projectDir, forceOptions(), freshResult());

    const content = readFileSync(agentsMdPath, 'utf-8');
    expect(content).toContain('<!-- monomind-block:agents-md -->');
    expect(content).toContain('<!-- /monomind-block:agents-md -->');
    expect(content).toContain(GENERATED_TITLE);
  });
});

// Four init writers used to write AGENTS.md (codex, opencode, kimi: two
// skip-if-exists, one managed block under --force), so which body won
// depended on write order. writeAgentsMd is now the one writer: one managed
// block per selected runtime, always written in the same order.
describe('AGENTS.md has one owner (writeAgentsMd)', () => {
  let projectDir: string;
  let agentsMdPath: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'monomind-agents-md-owner-'));
    agentsMdPath = join(projectDir, 'AGENTS.md');
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  const count = (text: string, needle: string) => text.split(needle).length - 1;

  function allThree(force: boolean) {
    return {
      ...DEFAULT_INIT_OPTIONS,
      targetDir: projectDir,
      force,
      components: {
        ...DEFAULT_INIT_OPTIONS.components,
        codex: true,
        opencode: true,
        kimicode: true,
      },
    };
  }

  it('the per-runtime writers no longer write AGENTS.md themselves', async () => {
    const options = allThree(true);
    await writeCodexFiles(projectDir, options, freshResult());
    await writeOpencodeFiles(projectDir, options, freshResult());
    await writeKimiFiles(projectDir, options, freshResult());
    expect(existsSync(agentsMdPath)).toBe(false);
  });

  it('writes ONE shared agents-md block even when all three runtimes are selected', () => {
    const result = freshResult();
    writeAgentsMd(projectDir, allThree(false), result);

    const text = readFileSync(agentsMdPath, 'utf-8');
    expect(count(text, '<!-- monomind-block:agents-md -->')).toBe(1);
    expect(count(text, '<!-- /monomind-block:agents-md -->')).toBe(1);
    expect(text).not.toContain('<!-- monomind-block:agents-md:codex -->');
    expect(text).not.toContain('<!-- monomind-block:agents-md:kimi -->');
    expect(text).toContain('# AGENTS.md — Monomind');
    expect(result.created.files).toEqual(['AGENTS.md']);
  });

  it('is byte-identical on a re-run, with and without --force', () => {
    writeAgentsMd(projectDir, allThree(false), freshResult());
    const first = readFileSync(agentsMdPath, 'utf-8');
    writeAgentsMd(projectDir, allThree(true), freshResult());
    expect(readFileSync(agentsMdPath, 'utf-8')).toBe(first);
    const result = freshResult();
    writeAgentsMd(projectDir, allThree(false), result);
    expect(readFileSync(agentsMdPath, 'utf-8')).toBe(first);
    expect(result.skipped).toContain('AGENTS.md');
  });

  it('heals a file an older skip-if-exists writer left unmarked into one shared block', () => {
    // Codex won the race in an older release: its body, unwrapped.
    writeFileSync(agentsMdPath, `# Project\n\nOur notes.\n\n${generateCodexAgentsMd()}`);
    writeAgentsMd(projectDir, allThree(true), freshResult());
    const healed = readFileSync(agentsMdPath, 'utf-8');
    expect(count(healed, '<!-- monomind-block:agents-md -->')).toBe(1);
    expect(healed).not.toContain('# AGENTS.md — Monomind on Codex');
    expect(healed.startsWith('# Project\n\nOur notes.')).toBe(true);

    // Kimi won it instead: same single block, whatever wrote first.
    writeFileSync(agentsMdPath, `# Project\n\nOur notes.\n\n${generateKimiAgentsMd()}`);
    writeAgentsMd(projectDir, allThree(true), freshResult());
    const other = readFileSync(agentsMdPath, 'utf-8');
    expect(count(other, '<!-- monomind-block:agents-md -->')).toBe(1);
    expect(other).not.toContain('# AGENTS.md — Monomind on Kimi Code');
    expect(other.replace(/\n+/g, '\n')).toBe(healed.replace(/\n+/g, '\n'));
  });

  it('init upgrade migrates legacy multi-block AGENTS.md to one shared block without touching user text', async () => {
    const legacy = [
      '# User Header',
      '',
      'Keep this top note verbatim.',
      '',
      '<!-- monomind-block:agents-md:codex -->',
      generateCodexAgentsMd().trimEnd(),
      '<!-- /monomind-block:agents-md:codex -->',
      '',
      '## Middle User Section',
      'Keep this middle note verbatim.',
      '',
      '<!-- monomind-block:agents-md -->',
      generateAgentsMd().trimEnd(),
      '<!-- /monomind-block:agents-md -->',
      '',
      '<!-- monomind-block:agents-md:kimi -->',
      generateKimiAgentsMd().trimEnd(),
      '<!-- /monomind-block:agents-md:kimi -->',
      '',
      '## Bottom User Section',
      'Keep this bottom note verbatim.',
      '',
    ].join('\n');
    writeFileSync(agentsMdPath, legacy);

    const up = await executeUpgrade(projectDir, false);
    expect(up.success).toBe(true);
    expect(up.updated).toContain('AGENTS.md');

    const migrated = readFileSync(agentsMdPath, 'utf-8');
    expect(count(migrated, '<!-- monomind-block:agents-md -->')).toBe(1);
    expect(migrated).not.toContain('<!-- monomind-block:agents-md:codex -->');
    expect(migrated).not.toContain('<!-- monomind-block:agents-md:kimi -->');
    expect(migrated).toContain('# User Header');
    expect(migrated).toContain('Keep this top note verbatim.');
    expect(migrated).toContain('## Middle User Section');
    expect(migrated).toContain('Keep this middle note verbatim.');
    expect(migrated).toContain('## Bottom User Section');
    expect(migrated).toContain('Keep this bottom note verbatim.');
    expect(migrated).toContain(generateSharedAgentsMd().split('\n')[0]!);
  });

  it('cleanup plan finds and strips both unified and legacy multi-block AGENTS.md', () => {
    // Unified block mixed with user text -> strip
    writeAgentsMd(projectDir, allThree(false), freshResult());
    const unified = readFileSync(agentsMdPath, 'utf-8');
    writeFileSync(agentsMdPath, `# My Repo\n\nCustom rules.\n\n${unified}`);
    const plan1 = buildCleanupPlan(projectDir, { keepConfig: false, purgeData: false });
    expect(plan1.ok).toBe(true);
    if (plan1.ok) {
      const entry = plan1.entries.find((e) => e.path === 'AGENTS.md');
      expect(entry?.action).toBe('strip');
      expect(entry?.content).toContain('# My Repo');
      expect(entry?.content).not.toContain('monomind-block');
    }

    // Unified block alone -> remove
    writeFileSync(agentsMdPath, unified);
    const plan2 = buildCleanupPlan(projectDir, { keepConfig: false, purgeData: false });
    expect(plan2.ok).toBe(true);
    if (plan2.ok) {
      const entry = plan2.entries.find((e) => e.path === 'AGENTS.md');
      expect(entry?.action).toBe('remove');
    }
  });

  it('writes nothing when no AGENTS.md runtime is selected', () => {
    writeAgentsMd(projectDir, { ...DEFAULT_INIT_OPTIONS, targetDir: projectDir }, freshResult());
    expect(existsSync(agentsMdPath)).toBe(false);
  });

  it('preserves user text byte-for-byte (incl. CRLF and triple blank lines in code blocks) when stripping legacy blocks', async () => {
    const topUser = '# User Header\r\n\r\n```txt\r\nline1\r\n\r\n\r\nline2\r\n```\r\n\r\n';
    const midUser = '\r\n\r\n## Middle\r\n\r\n\r\nkeep triple blank lines\r\n';
    const botUser = '\r\n## Footer\r\n\r\n\r\nend.\r\n';
    const legacy =
      topUser +
      `<!-- monomind-block:agents-md:codex -->\r\n${generateCodexAgentsMd().trimEnd().replace(/\n/g, '\r\n')}\r\n<!-- /monomind-block:agents-md:codex -->\r\n` +
      midUser +
      `<!-- monomind-block:agents-md -->\r\n${generateAgentsMd().trimEnd().replace(/\n/g, '\r\n')}\r\n<!-- /monomind-block:agents-md -->\r\n` +
      `<!-- monomind-block:agents-md:kimi -->\r\n${generateKimiAgentsMd().trimEnd().replace(/\n/g, '\r\n')}\r\n<!-- /monomind-block:agents-md:kimi -->\r\n` +
      botUser;
    writeFileSync(agentsMdPath, legacy);

    const up = await executeUpgrade(projectDir, false);
    expect(up.success).toBe(true);
    const after = readFileSync(agentsMdPath, 'utf-8');
    expect(after).toContain('```txt\r\nline1\r\n\r\n\r\nline2\r\n```');
    expect(after).toContain('## Middle\r\n\r\n\r\nkeep triple blank lines\r\n');
    expect(after).toContain('## Footer\r\n\r\n\r\nend.\r\n');
    expect(after).not.toContain('monomind-block:agents-md:codex');
    expect(after).not.toContain('monomind-block:agents-md:kimi');
  });

  it('generateKimiAgentsMd pairs memory_pattern-store with memory_pattern-search (same store)', () => {
    const md = generateKimiAgentsMd();
    expect(md).toContain('`mcp__monomind__memory_pattern-store` to save');
    expect(md).toContain('`mcp__monomind__memory_pattern-search` to recall');
    expect(md).not.toContain('`mcp__monomind__memory_kg_search` to recall');
  });

  it('init upgrade migrates an older Kimi AGENTS.md (with mismatched memory_kg_search recall) cleanly without false edit warnings', async () => {
    const oldKimiBody = generateKimiAgentsMd()
      .replaceAll('memory_pattern-search', 'memory_kg_search')
      .trimEnd();
    writeFileSync(
      agentsMdPath,
      [
        '# User Intro',
        '',
        'Keep this note.',
        '',
        '<!-- monomind-block:agents-md:kimi -->',
        oldKimiBody,
        '<!-- /monomind-block:agents-md:kimi -->',
        '',
      ].join('\n'),
    );

    const up = await executeUpgrade(projectDir, false);
    expect(up.success).toBe(true);
    expect(up.updated).toContain('AGENTS.md');
    expect(up.warnings ?? []).not.toEqual(
      expect.arrayContaining([expect.stringContaining('agents-md:kimi')]),
    );
    const after = readFileSync(agentsMdPath, 'utf-8');
    expect(after).toContain('# User Intro\n\nKeep this note.');
    expect(after).not.toContain('monomind-block:agents-md:kimi');
    expect(after).toContain('memory_pattern-search');
    expect(after).toContain('memory_pattern-store');
  });

  it('never silently drops a user-edited legacy agents-md:codex or agents-md:kimi block on upgrade', async () => {
    const { createHash } = await import('node:crypto');
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const origCodex = generateCodexAgentsMd().trimEnd();
    const editedCodex = `${origCodex}\n\n## My Custom Codex Rule\nNever touch prod.\n`;
    mkdirSync(join(projectDir, '.monomind'), { recursive: true });
    writeFileSync(
      join(projectDir, '.monomind', 'init-manifest.json'),
      JSON.stringify({
        version: 1,
        files: {},
        blocks: { 'AGENTS.md#agents-md:codex': sha(origCodex) },
      }),
    );
    writeFileSync(
      agentsMdPath,
      [
        '<!-- monomind-block:agents-md:codex -->',
        editedCodex,
        '<!-- /monomind-block:agents-md:codex -->',
        '',
        '<!-- monomind-block:agents-md -->',
        generateAgentsMd().trimEnd(),
        '<!-- /monomind-block:agents-md -->',
        '',
      ].join('\n'),
    );

    const up = await executeUpgrade(projectDir, false);
    expect(up.success).toBe(true);
    const after = readFileSync(agentsMdPath, 'utf-8');
    expect(after).toContain('## My Custom Codex Rule');
    expect(after).toContain('Never touch prod.');
    expect(up.warnings?.some((w) => w.includes('agents-md:codex'))).toBe(true);
  });

  it('leaves AGENTS.md untouched and reports a warning when markers are unclosed or duplicated', async () => {
    // 1. Unclosed marker
    const unclosed = '# User\n\n<!-- monomind-block:agents-md:codex -->\n# broken\n';
    writeFileSync(agentsMdPath, unclosed);
    const r1 = await executeUpgrade(projectDir, false);
    expect(readFileSync(agentsMdPath, 'utf-8')).toBe(unclosed);
    expect(r1.warnings?.some((w) => /unclosed|malformed/i.test(w))).toBe(true);

    // 2. Duplicated marker
    const dup = [
      '<!-- monomind-block:agents-md -->',
      'a',
      '<!-- /monomind-block:agents-md -->',
      '<!-- monomind-block:agents-md -->',
      'b',
      '<!-- /monomind-block:agents-md -->',
      '',
    ].join('\n');
    writeFileSync(agentsMdPath, dup);
    const r2 = await executeUpgrade(projectDir, false);
    expect(readFileSync(agentsMdPath, 'utf-8')).toBe(dup);
    expect(r2.warnings?.some((w) => /duplicat/i.test(w))).toBe(true);
  });
});
