/**
 * Where init reads a shipped skill from. The published CLI does not carry the
 * monodesign skill: its sources ship in `@monoes/monodesign`, a dependency, and
 * are compiled into a temp directory on first use. A tree that already holds
 * the skill (the source repo, `sourceBaseDir`) is used as it is.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
let compiledRoot: string | undefined;

function compileMonodesign(): string {
  if (compiledRoot) return compiledRoot;
  const { compileSkill } = require('@monoes/monodesign/compile-skill') as {
    compileSkill(target: string): string[];
  };
  const root = fs.mkdtempSync(path.join(tmpdir(), 'monomind-skill-'));
  process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  compileSkill(path.join(root, 'monodesign'));
  compiledRoot = root;
  return root;
}

/** The directory that holds `skillName`: `sourceSkillsDir`, or the compiled one. */
export function skillSourceRoot(sourceSkillsDir: string, skillName: string): string {
  if (skillName !== 'monodesign') return sourceSkillsDir;
  return fs.existsSync(path.join(sourceSkillsDir, skillName))
    ? sourceSkillsDir
    : compileMonodesign();
}
