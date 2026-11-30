/**
 * `init upgrade --add-missing` brings installed agents, commands and skills up
 * to date when they hold what monomind recorded or some release shipped, keeps
 * every file the user edited, and says which and why.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initCommand } from '../commands/init.js';
import { executeInit } from '../init/executor.js';
import { readInitManifest, recordManifestHashes } from '../init/init-manifest.js';
import { findSourceDir } from '../init/shared.js';
import { DEFAULT_INIT_OPTIONS } from '../init/types.js';
import { executeUpgrade, executeUpgradeWithMissing } from '../init/upgrade.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

/** core/coder.md as an earlier release shipped it. */
const SHIPPED_OLD = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'assets', 'coder.cd5c3dcc3.md.txt'),
  'utf8',
);
const AGENT = '.claude/agents/core/coder.md';
const COMMAND = '.claude/commands/mastermind/do.md';
const SKILL = '.claude/skills/mastermind-debug/SKILL.md';
const OLD = '---\nname: old\n---\nwhat an earlier install left\n';
const MINE = 'my own words\n';

let dir: string;
const at = (rel: string) => join(dir, rel);
const read = (rel: string) => readFileSync(at(rel), 'utf8');
const bundled = (rel: string) => {
  const [, kind, ...rest] = rel.split('/');
  return readFileSync(join(findSourceDir(kind as 'agents') as string, ...rest), 'utf8');
};
function put(rel: string, content: string): void {
  mkdirSync(dirname(at(rel)), { recursive: true });
  writeFileSync(at(rel), content);
}
/** `content` at `rel`, recorded as what monomind left there. */
function installed(rel: string, content: string): void {
  put(rel, content);
  recordManifestHashes(dir, 'files', {
    ...readInitManifest(dir)?.files,
    [rel]: createHash('sha256').update(content).digest('hex'),
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mm-stale-assets-'));
  await executeInit({
    ...DEFAULT_INIT_OPTIONS,
    targetDir: dir,
    deferDoctor: true,
    initMemory: false,
  });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('init upgrade --add-missing over an older install', () => {
  it('replaces agents, commands and skills monomind installed and nobody edited', async () => {
    for (const rel of [AGENT, COMMAND, SKILL]) installed(rel, OLD);
    const result = await executeUpgradeWithMissing(dir);
    expect(result.errors).toEqual([]);
    for (const rel of [AGENT, COMMAND, SKILL]) expect(read(rel), rel).toBe(bundled(rel));
    expect(result.refreshedAssets?.sort()).toEqual([AGENT, COMMAND, SKILL].sort());
    expect(result.keptAssets).toEqual([]);
    // Recorded again, so the next release can refresh them.
    expect(readInitManifest(dir)?.files?.[AGENT]).toBe(
      createHash('sha256').update(bundled(AGENT)).digest('hex'),
    );
  });

  it('replaces content an earlier release shipped, without a record', async () => {
    put(AGENT, SHIPPED_OLD);
    recordManifestHashes(dir, 'files', {});
    const result = await executeUpgradeWithMissing(dir);
    expect(read(AGENT)).toBe(bundled(AGENT));
    expect(result.refreshedAssets).toContain(AGENT);
  });

  it('keeps what the user edited or wrote, and says why', async () => {
    installed(SKILL, OLD);
    put(SKILL, MINE); // edited after monomind wrote it
    put(COMMAND, MINE);
    const files = { ...readInitManifest(dir)?.files };
    delete files[COMMAND]; // never recorded
    recordManifestHashes(dir, 'files', files);
    const result = await executeUpgradeWithMissing(dir);
    for (const rel of [SKILL, COMMAND]) {
      expect(read(rel)).toBe(MINE);
      expect(read(`${rel}.monomind-new`)).toBe(bundled(rel));
    }
    expect(result.keptAssets).toContainEqual({
      path: SKILL,
      why: 'edited since monomind installed it',
    });
    expect(result.keptAssets).toContainEqual({
      path: COMMAND,
      why: 'not a version monomind shipped (yours, or edited)',
    });
  });

  it('leaves an edit alone, unreported, when this release did not change the file', async () => {
    put(SKILL, MINE);
    const result = await executeUpgradeWithMissing(dir);
    expect(read(SKILL)).toBe(MINE);
    expect(existsSync(at(`${SKILL}.monomind-new`))).toBe(false);
    expect(result.keptAssets).toEqual([]);
  });

  it('adds a new file inside an installed entry, but not one the user deleted', async () => {
    const files = { ...readInitManifest(dir)?.files };
    delete files[AGENT]; // never installed here
    recordManifestHashes(dir, 'files', files);
    rmSync(at(AGENT));
    rmSync(at('.claude/agents/core/tester.md')); // installed, then deleted
    const result = await executeUpgradeWithMissing(dir);
    expect(read(AGENT)).toBe(bundled(AGENT));
    expect(result.refreshedAssets).toContain(AGENT);
    expect(existsSync(at('.claude/agents/core/tester.md'))).toBe(false);
  });

  it('a second run changes nothing', async () => {
    installed(AGENT, OLD);
    await executeUpgradeWithMissing(dir);
    const again = await executeUpgradeWithMissing(dir);
    expect(again.refreshedAssets).toEqual([]);
    expect(again.keptAssets).toEqual([]);
  });
});

describe('what the command prints', () => {
  async function run(): Promise<string> {
    const lines: string[] = [];
    const spies = (
      ['writeln', 'printWarning', 'printInfo', 'printSuccess', 'printBox'] as const
    ).map((m) =>
      vi.spyOn(output, m).mockImplementation(((a?: string, b?: string) => {
        lines.push([a, b].filter(Boolean).join('\n'));
      }) as never),
    );
    try {
      const upgrade = initCommand.subcommands!.find((c) => c.name === 'upgrade')!;
      await upgrade.action!({
        args: [],
        flags: { _: [], 'add-missing': true },
        cwd: dir,
        interactive: false,
      } as CommandContext);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    return lines.join('\n');
  }

  it('names what was updated and kept, and claims "up to date" only when true', async () => {
    installed(AGENT, OLD);
    put(SKILL, MINE);
    installed(COMMAND, OLD);
    put(COMMAND, MINE);
    const out = await run();
    expect(out).toContain(AGENT);
    expect(out).toContain(`${COMMAND}: edited since monomind installed it`);
    expect(out).not.toContain('already up to date');
    rmSync(at(`${COMMAND}.monomind-new`));
    put(COMMAND, bundled(COMMAND));
    expect(await run()).toContain('All skills, agents, and commands are already up to date');
  });
});

describe('plain init upgrade', () => {
  it('does not overwrite frontmatter the user edited', async () => {
    const edited = bundled(AGENT).replace(/^name: .*$/m, '$&\nmodel: opus');
    put(AGENT, edited);
    const result = await executeUpgrade(dir);
    expect(read(AGENT)).toBe(edited);
    expect(result.keptAgents).toContain('core/coder.md');
  });
});
