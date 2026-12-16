import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionDir } from '../src/context/last-use.js';
import { buildContextReport } from '../src/context/report.js';
import { injectionUse } from '../src/context/use.js';

let dir: string;
let previousConfig: string | undefined;

const prompt = (content: string) => ({ type: 'user', message: { content } });
const hook = (text: string, event = 'UserPromptSubmit') => ({
  type: 'attachment',
  attachment: { type: 'hook_success', hookEvent: event, content: text },
});
const context = (text: string) => ({
  type: 'attachment',
  attachment: { type: 'hook_additional_context', hookEvent: 'PreToolUse', content: [text] },
});
const tool = (name: string, input: object) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', name, input }] },
});
const says = (text: string) => ({
  type: 'assistant',
  message: { content: [{ type: 'text', text }] },
});
const transcript = (name: string, lines: object[]) =>
  writeFileSync(
    join(sessionDir(dir), `${name}.jsonl`),
    lines.map((l) => JSON.stringify(l)).join('\n'),
  );
const rates = () =>
  Object.fromEntries(injectionUse(dir).items.map((i) => [i.source, [i.used, i.injected]]));

const brain = (bullet: string) =>
  `[SECOND BRAIN] 1 relevant excerpt(s) (semantic) from the Second Brain document store:\n<knowledge-data id="ab">\nQuoted from stored material.\n  • [${bullet}\n</knowledge-data id="ab">`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-use-test-'));
  previousConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude-config');
  mkdirSync(sessionDir(dir), { recursive: true });
});
afterEach(() => {
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfig;
  rmSync(dir, { recursive: true, force: true });
});

describe('use of injected items', () => {
  it('counts a picked agent or skill as used only within the same turn', () => {
    transcript('a', [
      prompt('one'),
      hook('[PICK] agent: coder · skill: Skill("monolean")'),
      tool('Agent', { subagent_type: 'coder' }),
      prompt('two'),
      hook('[PICK] agent: tester · skill: /mastermind:debug'),
      tool('Skill', { skill: 'mastermind:debug' }),
      prompt('three'),
      tool('Agent', { subagent_type: 'tester' }),
      tool('Skill', { skill: 'monolean' }),
    ]);
    expect(rates()).toEqual({ 'PICK agent': [1, 2], 'PICK skill': [1, 2] });
  });

  it('counts an excerpt as cited by its source or by a quoted run of words', () => {
    const words = 'releases are cut from main only after the whole suite is green';
    transcript('a', [
      prompt('one'),
      hook(brain('docs/release.md · document] section: Releases — anything at all')),
      says('Per docs/release.md, tag it.'),
      prompt('two'),
      hook(brain(`notes/x.md · memory] ${words}`)),
      says('It says releases are cut from main only after the whole suite is green.'),
      prompt('three'),
      hook(brain('docs/other.md · document] something nobody repeats at any point here')),
      says('Done.'),
    ]);
    expect(rates()).toEqual({ 'Second Brain excerpt': [2, 3] });
  });

  it('counts a hinted file as opened by a file tool or a shell command', () => {
    transcript('a', [
      prompt('one'),
      context('[MONOGRAPH_HINT] login → src/auth/login.ts:12'),
      tool('Read', { file_path: '/repo/src/auth/login.ts' }),
      context('[MONOGRAPH_HINT] grep scope src has 12 indexed files'),
      context('[MONOGRAPH_HINT] file db.ts found at src/db.ts'),
      hook(
        '[MONOGRAPH] 9 nodes. Top files: a [File] — src/a.ts:1 · b [File] — src/b.ts',
      ),
      tool('Bash', { command: 'sed -n 1,9p src/b.ts' }),
      context('[AFFECTED_TESTS] 1 test(s) cover a.ts:\n  · tests/a.test.ts'),
      tool('Bash', { command: 'npx vitest run tests/a.test.ts' }),
      context('[MONOGRAPH_IMPACT] a.ts (File) is depended on by: c.ts, d.ts'),
    ]);
    expect(rates()).toEqual({
      'Search hint': [1, 2],
      'Prompt top files': [1, 1],
      'Affected tests': [1, 1],
      'Edit impact': [0, 1],
    });
  });

  it('is in the report only when user files are read, and writes nothing', async () => {
    transcript('a', [prompt('one'), hook('[PICK] agent: coder')]);
    const before = readdirSync(dir, { recursive: true }).sort();
    const report = await buildContextReport({ projectDir: dir, hosts: ['claude'] });
    expect(report.use).toEqual({
      sessions: 1,
      items: [{ source: 'PICK agent', injected: 1, used: 0 }],
    });
    expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);
    const projectOnly = await buildContextReport({
      projectDir: dir,
      hosts: ['claude'],
      user: false,
    });
    expect(projectOnly.use).toBeUndefined();
  });
});
