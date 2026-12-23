/**
 * The published CLI carries no monodesign skill: init compiles it from the
 * @monoes/monodesign dependency (init/skill-source.ts).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { skillSourceRoot } from '../init/skill-source.js';

const REPO_ROOT = resolve(__dirname, '../../../../..');
const bare = mkdtempSync(join(tmpdir(), 'skill-source-'));
afterAll(() => rmSync(bare, { recursive: true, force: true }));

/** Relative path -> content of every file under `dir`. */
function tree(dir: string): Map<string, string> {
  return new Map(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('._') && e.name !== '.DS_Store')
      .map((e) => {
        const file = join(e.parentPath, e.name);
        return [file.slice(dir.length + 1), readFileSync(file, 'base64')];
      }),
  );
}

describe('skillSourceRoot', () => {
  it('keeps a tree that holds the skill, and any other skill', () => {
    expect(skillSourceRoot(bare, 'mastermind')).toBe(bare);
    const own = join(bare, 'own');
    mkdirSync(join(own, 'monodesign'), { recursive: true });
    expect(skillSourceRoot(own, 'monodesign')).toBe(own);
  });

  it('compiles monodesign as sync-skill.mjs does when the tree lacks it', () => {
    execFileSync('node', ['packages/@monoes/monodesign/scripts/sync-skill.mjs'], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
    const compiled = skillSourceRoot(bare, 'monodesign');
    expect(compiled).not.toBe(bare);
    expect(existsSync(join(compiled, 'monodesign', 'SKILL.md'))).toBe(true);
    expect(tree(join(compiled, 'monodesign'))).toEqual(
      tree(join(REPO_ROOT, '.claude', 'skills', 'monodesign')),
    );
  });
});
