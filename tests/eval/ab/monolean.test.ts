// #723 step 6: the monolean A/B. The two arms differ only in the monolean instruction; the
// runner measures the diff each turn leaves. Offline: only git runs, in a temp dir.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../../packages/@monomind/cli/src/__tests__/tmp-track.js';
// @ts-expect-error plain .mjs helper without type declarations
import { diffStats, execArgs, filterTasks, summarizeRuns } from './lib.mjs';
// @ts-expect-error plain .mjs helper without type declarations
import { diffSince, monoleanPrompt, removeHarnessFiles, snapshotTree } from './workspace.mjs';

const AB = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(AB, '..', '..', '..');

describe('monolean arms (arms-monolean.json)', () => {
  const arms = JSON.parse(readFileSync(join(AB, 'arms-monolean.json'), 'utf8')).arms;

  it('differ only in the monolean instruction', () => {
    expect(Object.keys(arms)).toEqual(['plain', 'monolean']);
    const { monolean, ...rest } = arms.monolean;
    expect(monolean).toBe('full');
    expect(rest).toEqual(arms.plain);
    expect(arms.plain.settings).toBe('project');
    expect(arms.plain.setup).toEqual([]);
    expect(arms.plain.env).toEqual({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
  });

  it('sends the instruction as a system file', () => {
    const argv = execArgs({
      cli: 'c',
      runtime: 'claude',
      model: 'm',
      prompt: 'p',
      ws: '/ws',
      budgetUsd: 1,
      arm: arms.monolean,
      systemFile: '/ws/s.txt',
    });
    expect(argv[argv.indexOf('--system-file') + 1]).toBe('/ws/s.txt');
  });

  it('uses the shipped monolean skill, filtered to the level', () => {
    const text = monoleanPrompt('full', ROOT);
    expect(text).toMatch(/^MONOLEAN MODE ACTIVE — level: full/);
    expect(text).toContain('## The ladder');
    expect(text).toContain('| **full** |');
    expect(text).not.toContain('| **ultra** |');
    expect(text).not.toContain('argument-hint');
    expect(() => monoleanPrompt('max', ROOT)).toThrow();
  });
});

describe('diff of a turn', () => {
  it('counts lines and files, and keeps test files apart', () => {
    const numstat = [
      '10\t2\tsrc/a.js',
      '5\t0\ttest/a.test.js',
      '3\t0\tsrc/__tests__/b.js',
      '4\t1\tsrc/c.spec.ts',
      '-\t-\tlogo.png',
    ].join('\n');
    expect(diffStats(`${numstat}\n`, 'test/a.test.js\n')).toEqual({
      files: 5,
      newFiles: 1,
      added: 22,
      removed: 3,
      testAdded: 12,
      nonTestAdded: 10,
    });
    expect(diffStats('', '')).toMatchObject({ files: 0, added: 0 });
  });

  it('diffs the working tree against a snapshot without touching the index or history', () => {
    const ws = mkdtempSync(join(tmpdir(), 'mm-ab-diff-'));
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=ab', '-c', 'user.email=ab@example.invalid', ...a], {
        cwd: ws,
        encoding: 'utf8',
      });
    const put = (f: string, text: string) => {
      mkdirSync(dirname(join(ws, f)), { recursive: true });
      writeFileSync(join(ws, f), text);
    };
    git('init', '-q');
    put('a.js', 'one\ntwo\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'baseline');
    put('setup.md', 'written by arm setup\n');
    const base = snapshotTree(ws);
    put('a.js', 'one\nTWO\nthree\n');
    put('new.js', 'x\n');
    put('node_modules/dep/index.js', 'y\n');
    put('.monomind/state.json', '{}\n');
    const head = git('rev-parse', 'HEAD');
    const status = git('status', '--porcelain');
    expect(diffSince(ws, base)).toEqual({
      files: 2,
      newFiles: 1,
      added: 3,
      removed: 1,
      testAdded: 0,
      nonTestAdded: 3,
    });
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('status', '--porcelain')).toBe(status);
  });

  it('summarizes diff size per arm, over all runs and over successful ones', () => {
    const run = (success: boolean, added: number) => ({
      arm: 'plain',
      status: 'done',
      success,
      wallMs: 1,
      diff: { files: 1, newFiles: 0, added, removed: 1, testAdded: 0, nonTestAdded: added },
    });
    const s = summarizeRuns([run(true, 10), run(false, 100), run(true, 20)]);
    expect(s.plain.diff).toMatchObject({ n: 3, addedMean: 130 / 3, addedMedian: 20 });
    expect(s.plain.successDiff).toMatchObject({
      n: 2,
      addedMean: 15,
      nonTestAddedMedian: 15,
      removedMean: 1,
      filesMean: 1,
      newFilesMean: 0,
    });
  });
});

describe('workspace the hidden check sees', () => {
  it('holds the fixture and the agent edits, not git or what arm setup and hooks wrote', () => {
    const ws = mkdtempSync(join(tmpdir(), 'mm-ab-check-'));
    const put = (f: string, text: string) => {
      mkdirSync(dirname(join(ws, f)), { recursive: true });
      writeFileSync(join(ws, f), text);
    };
    put('src/a.js', 'oldName\n');
    put('.github/ci.yml', 'ci\n');
    const fixture = readdirSync(ws);
    // harness git init, arm setup
    for (const f of ['.git/index', '.claude/s.md', 'CLAUDE.md', '.mcp.json']) put(f, 'oldName\n');
    const setupAdded = readdirSync(ws).filter((e) => !fixture.includes(e));
    // the turn: the agent edits and adds, hooks write tool state
    put('src/a.js', 'newName\n');
    put('notes.md', 'agent file\n');
    put('.monomind/monograph.db', 'oldName\n');
    put('.swarm/log', 'oldName\n');
    removeHarnessFiles(ws, { fixture, setupAdded });
    expect(readdirSync(ws).sort()).toEqual(['.github', 'notes.md', 'src']);
    expect(readFileSync(join(ws, 'src/a.js'), 'utf8')).toBe('newName\n');
  });

  it('keeps a tool-state directory that the fixture itself ships', () => {
    const ws = mkdtempSync(join(tmpdir(), 'mm-ab-check-'));
    mkdirSync(join(ws, '.claude'));
    mkdirSync(join(ws, '.git'));
    removeHarnessFiles(ws, { fixture: ['.claude'], setupAdded: ['.git'] });
    expect(readdirSync(ws)).toEqual(['.claude']);
  });
});

describe('filterTasks', () => {
  const tasks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('keeps the named tasks, everything without a filter, and refuses unknown ids', () => {
    expect(filterTasks(tasks)).toEqual(tasks);
    expect(filterTasks(tasks, 'c,a')).toEqual([{ id: 'a' }, { id: 'c' }]);
    expect(() => filterTasks(tasks, 'a,zz')).toThrow(/zz/);
  });
});
