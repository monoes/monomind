import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkDeprecatedSkills,
  findDeprecatedCommands,
  findDeprecatedSkills,
} from '../commands/doctor-project-checks.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

/** The 7 bookkeeping-only org-admin skills removed after C1 deprecation. */
const REMOVED_C1_SKILLS = [
  'mastermind-access',
  'mastermind-environments',
  'mastermind-invite-landing',
  'mastermind-invites',
  'mastermind-join-queue',
  'mastermind-plugin-manager',
  'mastermind-secrets',
];

/** Shipped skills currently marked Deprecated: (strip item 6). */
const DEPRECATED_SKILLS = ['agentic-jujutsu'];

function writeSkill(root: string, tree: string, name: string, description: string): void {
  const dir = join(root, tree, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: "${description}"\n---\n\n# ${name}\n`,
  );
}

function writeCommand(
  root: string,
  tree: string,
  relPath: string,
  name: string,
  description: string,
): void {
  const file = join(root, tree, relPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\nname: ${name}\ndescription: "${description}"\n---\n\n# ${name}\n`);
}

describe('doctor: deprecated skills and commands', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mm-doctor-deprecated-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('passes when no installed skill or command is deprecated', async () => {
    writeSkill(root, '.claude/skills', 'mastermind-review', 'Review code');
    writeCommand(root, '.claude/commands', 'mastermind/do.md', 'mastermind:do', 'Execute task');
    const r = await checkDeprecatedSkills(root);
    expect(r.status).toBe('pass');
  });

  it('passes when the project has no skill or command trees', async () => {
    expect((await checkDeprecatedSkills(root)).status).toBe('pass');
  });

  it('warns and names each deprecated skill once across platform trees', async () => {
    writeSkill(root, '.claude/skills', 'mastermind-secrets', 'Deprecated: Mastermind secrets');
    writeSkill(root, '.agents/skills', 'mastermind-secrets', 'Deprecated: Mastermind secrets');
    writeSkill(root, '.gemini/skills', 'mastermind-access', 'Deprecated: Mastermind access');
    writeSkill(root, '.claude/skills', 'mastermind-review', 'Review code, not Deprecated: here');
    expect(findDeprecatedSkills(root)).toEqual(['mastermind-access', 'mastermind-secrets']);
    const r = await checkDeprecatedSkills(root);
    expect(r.status).toBe('warn');
    expect(r.message).toContain('2 deprecated skill(s)');
    expect(r.message).toContain('mastermind-access, mastermind-secrets');
    expect(r.fix).toBeTruthy();
  });

  it('warns when deprecated slash commands are installed', async () => {
    writeCommand(
      root,
      '.claude/commands',
      'coordination/agent-spawn.md',
      'coordination:agent-spawn',
      'Deprecated: use Task tool instead.',
    );
    writeCommand(
      root,
      '.opencode/command',
      'coordination-agent-spawn.md',
      'coordination:agent-spawn',
      'Deprecated: use Task tool instead.',
    );
    writeCommand(
      root,
      '.claude/commands',
      'mastermind/do.md',
      'mastermind:do',
      'Active command, not Deprecated: here',
    );
    expect(findDeprecatedCommands(root)).toEqual(['coordination:agent-spawn']);
    const r = await checkDeprecatedSkills(root);
    expect(r.status).toBe('warn');
    expect(r.message).toContain('1 deprecated command(s)');
    expect(r.message).toContain('coordination:agent-spawn');
    expect(r.fix).toContain('packs remove swarm');
  });

  it('ships agentic-jujutsu and the 34 swarm-pack commands with Deprecated:, and removed C1 skills are gone', () => {
    const skillsDir = join(REPO_ROOT, '.claude', 'skills');
    const shipped = new Set(readdirSync(skillsDir));
    for (const removed of REMOVED_C1_SKILLS) {
      expect(shipped.has(removed), `${removed} should be removed`).toBe(false);
    }
    const deprecated = [...shipped].filter((d) => {
      try {
        return /^description:\s*"Deprecated:/m.test(
          readFileSync(join(skillsDir, d, 'SKILL.md'), 'utf8'),
        );
      } catch {
        return false;
      }
    });
    expect(deprecated.sort()).toEqual(DEPRECATED_SKILLS);
    expect(findDeprecatedSkills(REPO_ROOT)).toEqual(DEPRECATED_SKILLS);
    expect(findDeprecatedCommands(REPO_ROOT).length).toBe(34);
  });
});
