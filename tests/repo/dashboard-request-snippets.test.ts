/**
 * Shell snippets in the shipped commands, skills and agents reach the dashboard
 * through `.claude/helpers/dashboard-post.cjs`, which applies the address and
 * token-file rules. They never read the token or fill its header themselves.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HELPER_FILES } from '../../packages/@monomind/cli/src/init/helpers-generator.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = 'packages/@monomind/cli';

/** The source trees, and the derived trees the test setup generates from them. */
const SHIPPED = [
  '.claude/agents',
  '.claude/commands',
  '.claude/skills',
  `${CLI}/claude-overlay`,
  `${CLI}/.claude/agents`,
  `${CLI}/.claude/commands`,
  `${CLI}/.claude/skills`,
  '.agents/skills',
  '.gemini/skills',
];

const BY_HAND: [string, RegExp][] = [
  ['reads the token file', /\b(cat|head|tail|sed|awk|jq|read)\b[^\n]*dashboard-token/],
  ['redirects from the token file', /\$\(\s*<[^)\n]*dashboard-token/],
  ['fills the token header', /x-monomind-token\s*:\s*[$`]/i],
  ['posts an event itself', /\bcurl\b[^\n]*\/api\/mastermind\/event/],
];

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    if (name.startsWith('._') || name === 'node_modules') return [];
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.(md|sh|ya?ml|toml)$/.test(name) ? [full] : [];
  });
}

const shipped = SHIPPED.flatMap((dir) => files(join(ROOT, dir)));
const read = (file: string) => readFileSync(file, 'utf8');

describe('dashboard requests in shipped snippets', () => {
  it('scans the source and the packaged trees', () => {
    const seen = shipped.map((f) => relative(ROOT, f));
    expect(seen).toContain('.claude/commands/mastermind/_repeat.md');
    expect(seen).toContain(`${CLI}/.claude/commands/mastermind/_repeat.md`);
    expect(seen).toContain('.claude/skills/mastermind-stoporg/SKILL.md');
  });

  it('recognizes a hand-written request', () => {
    const line =
      'curl -s "${CTRL_URL}/x" -H "x-monomind-token: $(cat "$R/.monomind/dashboard-token")"';
    expect(BY_HAND.filter(([, re]) => re.test(line)).length).toBeGreaterThan(1);
  });

  it('leaves reading and sending the token to the helper', () => {
    const found = shipped.flatMap((file) =>
      read(file)
        .split('\n')
        .flatMap((line, i) =>
          BY_HAND.filter(([, re]) => re.test(line)).map(
            ([what]) => `${relative(ROOT, file)}:${i + 1} ${what}`,
          ),
        ),
    );
    expect(found).toEqual([]);
  });

  it.each([
    '.claude/commands/mastermind/_repeat.md',
    '.claude/commands/mastermind/createorg.md',
    '.claude/commands/mastermind/master.md',
    '.claude/commands/mastermind/repeat.md',
    '.claude/commands/mastermind/runorg.md',
    '.claude/commands/mastermind/stoporg.md',
    '.claude/skills/mastermind-stoporg/SKILL.md',
  ])('%s calls the helper by project path with a known action', (rel) => {
    const calls = read(join(ROOT, rel))
      .split('\n')
      .filter((line) => line.includes('dashboard-post.cjs'));
    expect(calls.length).toBeGreaterThan(0);
    for (const line of calls) {
      // A line of a prompt template is a quoted string: check what it says.
      const quoted = line.trim().match(/^"(.*)" \+$/);
      const typed = quoted ? (JSON.parse(`"${quoted[1]}"`) as string) : line;
      expect(typed.trim()).toMatch(
        /^node "\$\{CLAUDE_PROJECT_DIR:-\$\(git rev-parse --show-toplevel 2>\/dev\/null \|\| pwd\)\}\/\.claude\/helpers\/dashboard-post\.cjs" (event \\$|org-stop "\$\{org_name\}")/,
      );
    }
  });

  it('installs and refreshes the helper with the other critical ones', () => {
    expect(HELPER_FILES['dashboard-post.cjs']).toMatchObject({
      forceSync: true,
      doctorTracked: true,
    });
    expect(existsSync(join(ROOT, CLI, '.claude', 'helpers', 'dashboard-post.cjs'))).toBe(true);
  });
});
