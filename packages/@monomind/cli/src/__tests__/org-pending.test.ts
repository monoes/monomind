/**
 * `monomind org pending`: one read-only list of everything in the project that
 * waits for the person, each with the command that resolves it.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orgCommand } from '../commands/org.js';
import { validateAction } from '../commands/org-observe.js';
import { signOrgDef } from '../orgrt/org-signature.js';
import { PlantWatch } from '../orgrt/planted-paths.js';
import { mkdtempSync } from './tmp-track.js';

let root: string;
let op: string;
let home: string;
let out: string[];

const orgDir = (...p: string[]) => join(root, '.monomind', 'orgs', ...p);
const def = (name: string) => ({ name, goal: 'g', roles: [{ id: 'coder', title: 'Coder' }] });
const write = (org: string, file: string, data: unknown) => {
  mkdirSync(orgDir(org), { recursive: true });
  writeFileSync(orgDir(org, file), typeof data === 'string' ? data : JSON.stringify(data));
};
const addOrg = (name: string, sign = true) => {
  mkdirSync(orgDir(), { recursive: true });
  writeFileSync(orgDir(`${name}.json`), JSON.stringify(def(name)));
  if (sign) signOrgDef(root, name, def(name), { dir: op });
};

const pending = () => orgCommand.subcommands!.find((c) => c.name === 'pending')!;
const run = async (format?: string) =>
  pending().action!({
    args: [],
    flags: { _: [], format: format ?? '' },
    cwd: root,
    interactive: false,
  });

interface Item {
  kind: string;
  org: string | null;
  role: string | null;
  id: string | null;
  ts: number | null;
  summary: string;
  command: string;
}
const items = async (): Promise<Item[]> => ((await run('json'))!.data as { items: Item[] }).items;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pending-root-'));
  op = mkdtempSync(join(tmpdir(), 'pending-op-'));
  home = mkdtempSync(join(tmpdir(), 'pending-home-'));
  vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', op);
  vi.stubEnv('HOME', home);
  out = [];
  vi.spyOn(console, 'log').mockImplementation((t) => {
    out.push(String(t));
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('org pending', () => {
  it('prints one line and succeeds when nothing waits, writing nothing', async () => {
    const res = await run();
    expect(res?.success).toBe(true);
    expect(out).toEqual(['Nothing is waiting for you.']);
    expect(readdirSync(op)).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
  });

  it('lists unsigned and changed orgs, approvals, gates, questions and notices', async () => {
    addOrg('signed');
    addOrg('fresh', false);
    addOrg('edited');
    writeFileSync(
      orgDir('edited.json'),
      JSON.stringify({ ...def('edited'), run_config: { a: 1 } }),
    );
    write('signed', 'approvals.json', {
      approvals: [
        {
          roleId: 'coder',
          action: 'Bash',
          question: 'Approve Bash tool call?',
          input: { command: 'npm test' },
          ts: 10,
          approved: null,
          requestId: 'apr-1',
        },
        { roleId: 'coder', action: 'WebFetch', question: 'q', ts: 1, approved: false },
      ],
    });
    const gate = { description: 'ship?', roleId: 'coder' };
    write('signed', 'gates.json', {
      gates: [
        { ...gate, id: 'gate-1', name: 'ship', status: 'pending', createdAt: 20 },
        { ...gate, id: 'gate-2', name: 'old', status: 'approved', createdAt: 1 },
      ],
    });
    const notice =
      '[for the operator] org signed: 1 path(s) appeared.\n  /p/.mcp.json -> /q/0-.mcp.json';
    write('signed', 'questions.json', {
      questions: [
        { questionId: 'q-1', role: 'coder', question: 'Which URL?', ts: 30, answer: null },
        { questionId: 'q-2', role: 'coder', question: 'done', ts: 1, answer: 'yes' },
        { questionId: 'q-3', role: '@operator', question: notice, ts: 40, answer: null },
      ],
    });

    const list = await items();

    // Oldest first: the file-backed ones by their own time, the orgs by mtime.
    expect(list.slice(0, 4).map((i) => [i.kind, i.org, i.command])).toEqual([
      ['approval', 'signed', 'monomind org approve signed coder Bash --request apr-1'],
      ['gate', 'signed', 'monomind org gate-approve signed gate-1'],
      ['question', 'signed', 'monomind org answer signed q-1 "<your answer>"'],
      ['quarantine', 'signed', 'monomind org questions dismiss signed q-3'],
    ]);
    expect(
      list
        .slice(4)
        .map((i) => `${i.kind}:${i.command}`)
        .sort(),
    ).toEqual(['signature:monomind org sign edited', 'signature:monomind org sign fresh']);
    expect(list[0]).toEqual({
      kind: 'approval',
      org: 'signed',
      role: 'coder',
      id: 'apr-1',
      ts: 10,
      summary: 'coder wants Bash: {"command":"npm test"}',
      command: 'monomind org approve signed coder Bash --request apr-1',
    });
    expect(list[3].summary).toContain('/p/.mcp.json');

    out.length = 0;
    await run();
    const line = out.find((l) => l.includes('gate-approve signed gate-1'))!;
    expect(line).toMatch(
      /^signed\s+\d+d\s+gate from coder: ship — ship\?\s+→ monomind org gate-approve signed gate-1$/,
    );
  });

  it('lists a protected path waiting for approve-paths', async () => {
    addOrg('o');
    new PlantWatch(root, 'o', () => {}, op).add({ home, env: {}, orgRoot: root, cwd: root });
    writeFileSync(join(root, '.mcp.json'), '{"mcpServers":{}}');

    const list = await items();

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'path', org: null });
    expect(list[0].command).toContain('monomind org approve-paths ');
    expect(list[0].command).toContain('.mcp.json');
  });

  it('shows file text on one bounded line without control characters', async () => {
    addOrg('o');
    const escapes = '\u001b]0;title\u0007line one\nline two\r\u001b[31m\u009b2K\u202e';
    write('o', 'questions.json', {
      questions: [
        {
          questionId: 'q-1',
          role: 'coder\u001b[2J',
          question: `${escapes}${'x'.repeat(900)}`,
          ts: 1,
          answer: null,
        },
      ],
    });

    const [item] = await items();
    out.length = 0;
    await run();

    expect(item.summary).toContain('line one line two');
    expect(item.summary.length).toBeLessThanOrEqual(200);
    expect(item.role).toBe('coder');
    // Nothing but the newlines between lines.
    expect(out.join('')).not.toMatch(/[\p{Cc}\u202e]/u);
    expect(out.find((l) => l.includes('q-1'))).toContain('line one line two');
  });

  it('never builds a command that a shell would read differently', async () => {
    addOrg('o');
    const entry = { question: 'q', approved: null };
    write('o', 'approvals.json', {
      approvals: [
        { ...entry, roleId: 'x; touch pwned', action: "it's", ts: 1 },
        { ...entry, roleId: '--all', action: 'Bash', ts: 2 },
        { ...entry, roleId: 'a\nb', action: 'Bash', ts: 3 },
      ],
    });

    expect((await items()).map((i) => i.command)).toEqual([
      `monomind org approve o 'x; touch pwned' 'it'\\''s'`,
      'monomind org approvals o',
      'monomind org approvals o',
    ]);
  });

  it('reports a state file it cannot read and still lists the rest', async () => {
    addOrg('o', false);
    write('o', 'approvals.json', '{ not json');

    const list = await items();

    expect(list.map((i) => i.kind).sort()).toEqual(['signature', 'unreadable']);
    expect(list.find((i) => i.kind === 'unreadable')?.command).toBe('monomind org approvals o');
    expect(readFileSync(orgDir('o', 'approvals.json'), 'utf8')).toBe('{ not json');
  });

  const SHELLS = [
    ['/bin/zsh', ['-f']],
    ['/bin/bash', ['--norc', '--noprofile']],
  ] as const;
  const ODD = [
    ...['=sh', '=nonexistent', '~root', 'a=~', '$(echo x)', '`echo x`', '*', '?', '[a]', '{a,b}'],
    ...['!x', '#x', '^x', '%1', 'a b', 'a;b', '&', '|', '<', '>', '\\', '"q"', "it's", '$HOME'],
    'plain.id_1:2/3@x=y',
  ];

  it.each(SHELLS)('builds commands %s reads back unchanged', async (shell, noRc) => {
    if (!existsSync(shell)) return;
    addOrg('o');
    write('o', 'approvals.json', {
      approvals: ODD.map((roleId, ts) => ({
        roleId,
        action: 'Bash',
        question: 'q',
        ts,
        approved: null,
      })),
    });
    // Something for a glob to match.
    writeFileSync(join(home, 'a'), '');

    for (const [i, item] of (await items()).entries()) {
      const words = item.command.replace(/^monomind /, '');
      const read = execFileSync(shell, [...noRc, '-c', `printf '%s\\n' ${words}`], {
        cwd: home,
        env: { HOME: home, PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
      });
      expect(read.split('\n').slice(0, -1)).toEqual(['org', 'approve', 'o', ODD[i], 'Bash']);
    }
  });

  it('points at a validate that reports a forbidden key', async () => {
    addOrg('bad', false);
    writeFileSync(
      orgDir('bad.json'),
      JSON.stringify(def('bad')).replace('{', '{"__proto__":{"polluted":true},'),
    );

    expect((await items()).map((i) => i.command)).toEqual(['monomind org validate bad']);
    out.length = 0;
    const res = await validateAction({ args: ['bad'], flags: { _: [] }, cwd: root } as never);

    expect(res.success).toBe(false);
    expect(out.join('\n')).toContain('forbidden key "__proto__"');
    expect(out.join('\n')).not.toContain('bad: valid');
  });

  it('lists a path once when the project is reached through a symlink', async () => {
    addOrg('o');
    const real = realpathSync(root);
    execFileSync('git', ['init', '-q', real], { env: { HOME: home, PATH: process.env.PATH } });
    new PlantWatch(real, 'o', () => {}, op).add({ home, env: {}, orgRoot: real, cwd: real });
    writeFileSync(join(real, '.mcp.json'), '{"mcpServers":{}}');
    const link = join(mkdtempSync(join(tmpdir(), 'pending-link-')), 'project');
    symlinkSync(real, link);
    root = link;

    expect((await items()).filter((i) => i.kind === 'path')).toHaveLength(1);
  });
});
