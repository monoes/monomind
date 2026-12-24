/**
 * GH #422: the mastermind "Paperclip" admin skills misled.
 * - mastermind-approval-detail read `.monomind/orgs/<org>-approvals.json`; the real
 *   queue is `.monomind/orgs/<org>/approvals.json`, served by `monomind org
 *   approvals|approve|deny`. The skill now drives that CLI.
 * - The seven bookkeeping-only skills (secrets / environments / plugin-manager /
 *   invites / invite-landing / join-queue / access) were deprecated in 2.29.3
 *   and removed.
 * - Most "invoked by `mastermind:X`" lines named slash commands that do not
 *   exist. Every remaining one must resolve to `.claude/commands/mastermind/X.md`.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, '.claude/skills');
const COMMANDS_DIR = join(REPO_ROOT, '.claude/commands/mastermind');
const read = (skill: string): string => readFileSync(join(SKILLS_DIR, skill, 'SKILL.md'), 'utf8');

describe('mastermind-approval-detail', () => {
  const md = read('mastermind-approval-detail');

  it('no longer reads the nonexistent <org>-approvals.json side file', () => {
    expect(md).not.toMatch(/-approvals\.json/);
    expect(md).not.toMatch(/-approval-comments\.jsonl/);
  });

  it('drives the real approvals CLI', () => {
    for (const cmd of ['monomind org approvals', 'monomind org approve', 'monomind org deny']) {
      expect(md).toContain(cmd);
    }
  });
});

describe.each([
  'mastermind-secrets',
  'mastermind-environments',
  'mastermind-plugin-manager',
  'mastermind-invites',
  'mastermind-invite-landing',
  'mastermind-join-queue',
  'mastermind-access',
])('%s (removed bookkeeping-only skill)', (skill) => {
  it('is no longer shipped under .claude/skills', () => {
    expect(existsSync(join(SKILLS_DIR, skill, 'SKILL.md'))).toBe(false);
  });
});

describe('"invoked by `mastermind:X`" lines', () => {
  const skills = readdirSync(SKILLS_DIR).filter((d) => existsSync(join(SKILLS_DIR, d, 'SKILL.md')));

  it('scans the skill tree', () => {
    expect(skills.length).toBeGreaterThan(20);
  });

  it.each(skills)('%s names only slash commands that exist', (skill) => {
    const md = read(skill);
    for (const m of md.matchAll(/invoked by `mastermind:([\w-]+)`/g)) {
      expect(existsSync(join(COMMANDS_DIR, `${m[1]}.md`)), `mastermind:${m[1]}`).toBe(true);
    }
  });
});
