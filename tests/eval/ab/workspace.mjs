// What the A/B runner reads and measures around a turn: the diff the agent left in its
// workspace and the monolean instruction an arm sends. No spawning besides git.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffStats } from './lib.mjs';

/** Directories hooks and tools may create during a turn. */
const TOOL_STATE = ['.monomind', '.claude', '.swarm'];

/** Not the agent's work: installed dependencies and the tool state. */
const EXCLUDE = ['node_modules', '**/node_modules/**', ...TOOL_STATE];

const git = (cwd, args, env) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 1 << 28,
  });

/** Tree hash of the working tree (untracked files included), via a throwaway index. */
export function snapshotTree(ws) {
  const dir = mkdtempSync(join(tmpdir(), 'mm-ab-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index') };
    git(ws, ['add', '-A'], env);
    return git(ws, ['write-tree'], env).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Before the hidden check: drop what the harness (`.git`) and the arm setup created
 * (`setupAdded`: the top-level entries not in the fixture) and the tool state hooks wrote,
 * unless the `fixture` (its top-level entries) ships it. The checks were verified on a bare
 * fixture, and the rename ones scan every file: a git index or a graph database that still
 * names the old symbol would fail a correct rename.
 */
export function removeHarnessFiles(ws, { fixture, setupAdded }) {
  const toolState = TOOL_STATE.filter((e) => !fixture.includes(e));
  for (const entry of new Set([...setupAdded, ...toolState]))
    rmSync(join(ws, entry), { recursive: true, force: true });
}

/** Lines and files changed since `base` (a snapshotTree hash). */
export function diffSince(ws, base) {
  const range = [base, snapshotTree(ws), '--', '.', ...EXCLUDE.map((p) => `:(exclude)${p}`)];
  const diff = (...flags) => git(ws, ['diff', '--no-renames', ...flags, ...range]);
  return diffStats(diff('--numstat'), diff('--diff-filter=A', '--name-only'));
}

/** The shipped monolean skill as the instruction of one level, rendered as monomind's hooks do. */
export function monoleanPrompt(level, root) {
  if (!['lite', 'full', 'ultra'].includes(level))
    throw new Error(`unknown monolean level ${level}`);
  const require = createRequire(import.meta.url);
  const helper = require(join(root, '.claude/helpers/monolean-instructions.cjs'));
  const skill = readFileSync(join(root, '.claude/skills/monolean/SKILL.md'), 'utf8');
  return `MONOLEAN MODE ACTIVE — level: ${level}\n\n${helper.filterSkillBodyForMode(skill, level)}`;
}
