/**
 * @monoes/monomindcli 2.16.2–2.16.4 shipped WITHOUT the monodesign skill. The
 * CLI no longer carries it: `init` compiles it from the @monoes/monodesign
 * dependency, and scripts/check-cli-pack.mjs asserts that package ships the
 * sources, that the CLI package holds no second copy and every other
 * SKILLS_MAP skill: in prepublishOnly (the publish fails) and in the publish
 * smoke test on the real tarball.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  duplicatedInPack,
  MONODESIGN_SOURCES,
  missingFromPack,
  packEntries,
  requiredPackFiles,
} from '../../scripts/check-cli-pack.mjs';
import { compileGeneratedSkills } from '../../scripts/sync-claude-trees.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_DIR = join(REPO_ROOT, 'packages/@monomind/cli');
const SCRIPT = join(REPO_ROOT, 'scripts', 'check-cli-pack.mjs');

describe('CLI package contents', () => {
  it('requires every SKILLS_MAP skill but monodesign, which the dependency ships', () => {
    const required = requiredPackFiles({ core: ['monodesign', 'mastermind-*'], x: ['foo'] });
    expect(required).toEqual(['.claude/skills/foo/SKILL.md']);
    expect(MONODESIGN_SOURCES).toContain('skill/SKILL.src.md');
    const { dependencies } = JSON.parse(readFileSync(join(CLI_DIR, 'package.json'), 'utf8'));
    expect(dependencies['@monoes/monodesign']).toBeDefined();
  });

  it('rejects a second copy of the monodesign skill', () => {
    const copy = 'package/.claude/skills/monodesign/SKILL.md';
    expect(duplicatedInPack([copy, 'package/.claude/skills/foo/SKILL.md'])).toEqual([copy]);
  });

  it('reports what a pack is missing, with or without the tarball package/ prefix', () => {
    const required = ['.claude/skills/monodesign/SKILL.md', '.claude/skills/foo/SKILL.md'];
    expect(missingFromPack(['package/.claude/skills/foo/SKILL.md'], required)).toEqual([
      '.claude/skills/monodesign/SKILL.md',
    ]);
    expect(
      missingFromPack(
        ['.claude/skills/foo/SKILL.md', '.claude/skills/monodesign/SKILL.md'],
        required,
      ),
    ).toEqual([]);
  });

  it('reads npm pack --json from npm 11 (array) and npm 12 (object keyed by name)', () => {
    const entry = { id: '@x/demo@1.0.0', name: '@x/demo', files: [{ path: 'index.js' }] };
    const npm11 = JSON.stringify([entry], null, 2);
    const npm12 = JSON.stringify({ '@x/demo': entry }, null, 2);
    expect(packEntries(npm11)).toEqual([entry]);
    expect(packEntries(npm12)).toEqual([entry]);
  });

  it('prepack compiles monodesign and prepublishOnly checks the pack after building', () => {
    const { scripts } = JSON.parse(readFileSync(join(CLI_DIR, 'package.json'), 'utf8'));
    expect(scripts.prepack).toContain('monodesign/scripts/sync-skill.mjs');
    const publish: string = scripts.prepublishOnly;
    expect(publish).toContain('scripts/check-cli-pack.mjs');
    expect(publish.indexOf('check-cli-pack.mjs')).toBeGreaterThan(publish.indexOf('npm run build'));
  });

  it('the publish smoke test asserts the packed tarball contents', () => {
    const workflow = readFileSync(
      join(REPO_ROOT, '.github/workflows/publish-smoke-test.yml'),
      'utf8',
    );
    expect(workflow).toContain('scripts/check-cli-pack.mjs');
  });

  it('the CLI package as packed from this checkout passes the check', () => {
    compileGeneratedSkills(REPO_ROOT);
    expect(() =>
      execFileSync('node', [SCRIPT, CLI_DIR], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }),
    ).not.toThrow();
  }, 180_000); // packing takes about 56 s alone and more under full-suite load
});
