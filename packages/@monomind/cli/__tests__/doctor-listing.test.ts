import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkListingBudget } from '../src/commands/doctor-listing-checks.js';
import { sessionDir } from '../src/context/last-use.js';

let root: string;
let project: string;

const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const skill = (name: string, chars: number) =>
  write(
    join(project, '.claude/skills', name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${'d'.repeat(chars)}\n---\n`,
  );
const installed = (packs: string[]) =>
  write(join(project, '.monomind/init-manifest.json'), JSON.stringify({ version: 1, packs }));
const transcript = (...lines: object[]) =>
  write(join(sessionDir(project), 's.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mm-listing-doctor-'));
  project = join(root, 'project');
  mkdirSync(project);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'config'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('doctor listing check', () => {
  it('passes within budget', async () => {
    skill('mastermind', 100);
    expect((await checkListingBudget(project)).status).toBe('pass');
  });

  it('names the least recently used packs, only as many as needed', async () => {
    skill('mastermind', 4000);
    skill('mastermind-createorg', 3000); // orgs: used
    skill('mastermind-backup', 3000); // org-admin: never used
    installed(['orgs', 'org-admin']);
    transcript({
      type: 'assistant',
      timestamp: '2026-10-01T10:00:00.000Z',
      message: {
        content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'mastermind-createorg' } }],
      },
    });
    const check = await checkListingBudget(project);
    expect(check.status).toBe('warn');
    expect(check.fix).toBe('monomind packs remove org-admin');
    expect(check.message).toContain('org-admin (no recorded use');
  });

  it('ranks used packs by their last use, and says when removing is not enough', async () => {
    skill('mastermind', 9000);
    skill('mastermind-createorg', 100);
    skill('mastermind-backup', 100);
    installed(['orgs', 'org-admin']);
    transcript(
      {
        type: 'user',
        timestamp: '2026-11-01T10:00:00.000Z',
        message: { content: '<command-name>/mastermind-backup</command-name>' },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:00:00.000Z',
        message: {
          content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'mastermind-createorg' } }],
        },
      },
    );
    const check = await checkListingBudget(project);
    expect(check.fix).toBe('monomind packs remove org-admin orgs');
    expect(check.message).toContain('last used 2026-11-01');
    expect(check.message).toContain('not enough');
  });
});
