/**
 * #879: in a git worktree the read tools used to find no index, answer
 * "No symbol found" and create an empty database. They must answer from the
 * main checkout's index with a notice, or say there is no index, and never
 * create one.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allMonographTools } from '../mcp-tools/monograph/index.js';
import { readResource } from '../mcp-tools/resource-router.js';
import type { MCPToolResult } from '../mcp-tools/types.js';

let base: string;
let main: string;
let worktree: string;
let bare: string; // a repo that has no index anywhere
let prevCwd: string | undefined;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    stdio: 'ignore',
  });

const dbOf = (root: string) => join(root, '.monomind', 'monograph.db');

async function call(name: string, input: Record<string, unknown> = {}) {
  const tool = allMonographTools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool not registered: ${name}`);
  const result = (await tool.handler(input, undefined)) as MCPToolResult;
  return {
    isError: result.isError === true,
    out: result.content.map((c) => (c as { text?: string }).text ?? '').join('\n'),
  };
}

/** Every tool that reads (or records into) the current project's index. */
const READ_CALLS: Array<[string, Record<string, unknown>]> = [
  ['monograph_query', { query: 'helper' }],
  ['monograph_suggest', { task: 'change helper' }],
  ['monograph_brief', { task: 'change helper' }],
  ['monograph_impact', { name: 'helper' }],
  ['monograph_context', { name: 'helper' }],
  ['monograph_neighbors', { name: 'helper' }],
  ['monograph_get_node', { id: 'helper' }],
  ['monograph_god_nodes', {}],
  ['monograph_augment', { query: 'helper' }],
  ['monograph_dead_code', {}],
  ['monograph_stats', {}],
  ['monograph_health', {}],
  ['monograph_staleness', {}],
  ['monograph_doctor', {}],
  ['monograph_detect_changes', {}],
  ['monograph_api_impact', { routePath: '/x' }],
  ['monograph_route_map', {}],
  ['monograph_cypher', { query: 'MATCH (a:Function) RETURN a.name' }],
  ['monograph_shortest_path', { source: 'a', target: 'b' }],
  ['monograph_community', { id: 1 }],
  ['monograph_surprises', {}],
  ['monograph_shape_check', {}],
  ['monograph_rename', { oldName: 'helper', newName: 'helper2' }],
  ['monograph_tool_map', {}],
  ['monograph_visualize', { format: 'json' }],
  ['monograph_export', { format: 'json' }],
  ['monograph_snapshot', { name: 's1' }],
  ['monograph_diff', { before: 's1' }],
  ['monograph_report', {}],
  ['monograph_wiki', {}],
  ['monograph_skill_gen', {}],
  ['monograph_install_skills', { platform: 'claude' }],
  ['monograph_agent_history', {}],
  ['monograph_agent_patterns', { group_by: 'agent_type' }],
  ['monograph_agent_record', { session_id: 's', agent_type: 'coder' }],
];

const NO_INDEX = /index not built|no monograph index|DB not found/i;

function initRepo(dir: string) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '.monomind/\nGRAPH_REPORT.md\n');
  writeFileSync(
    join(dir, 'src/util.ts'),
    'export function helper(n: string): string { return `hi ${n}`; }\n',
  );
  writeFileSync(
    join(dir, 'src/service.ts'),
    "import { helper } from './util.js';\nexport function greet(): string { return helper('a'); }\n",
  );
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
}

beforeAll(async () => {
  prevCwd = process.env.MONOMIND_CWD;
  base = mkdtempSync(join(tmpdir(), 'mg-worktree-'));
  main = join(base, 'main');
  worktree = join(base, 'wt');
  bare = join(base, 'bare');
  initRepo(main);
  initRepo(bare);
  // So monograph_diff gets as far as reading the live graph there.
  mkdirSync(join(bare, '.monomind/snapshots'), { recursive: true });
  writeFileSync(join(bare, '.monomind/snapshots/s1.json'), '{"nodes":[],"edges":[]}');
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(main, { codeOnly: true, onProgress: () => {} });
  git(main, 'worktree', 'add', '-q', '-b', 'feature', worktree);
  writeFileSync(join(worktree, 'src/added.ts'), 'export const added = 1;\n');
}, 120_000);

afterAll(() => {
  if (prevCwd === undefined) delete process.env.MONOMIND_CWD;
  else process.env.MONOMIND_CWD = prevCwd;
  rmSync(base, { recursive: true, force: true });
});

describe('read tools in a linked worktree', () => {
  beforeAll(() => {
    process.env.MONOMIND_CWD = worktree;
  });

  it('answers impact from the main checkout index, naming its revision and differing files', async () => {
    const head = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: main,
      encoding: 'utf8',
    }).trim();
    const { out, isError } = await call('monograph_impact', { name: 'helper' });
    expect(isError).toBe(false);
    expect(out).toContain('greet');
    expect(out).toContain('shared index of the main checkout');
    expect(out).toContain(head);
    expect(out).toContain('src/added.ts');
  });

  it.each(READ_CALLS)('%s uses the shared index and creates no database', async (name, input) => {
    const { out } = await call(name, input);
    expect(out).not.toMatch(NO_INDEX);
    expect(out).toContain('shared index of the main checkout');
    expect(existsSync(dbOf(worktree))).toBe(false);
  });

  it.each([
    ['monograph_context', { name: 'helper' }],
    ['monograph_impact', { name: 'helper' }],
    ['monograph_neighbors', { name: 'helper' }],
    ['monograph_shortest_path', { source: 'greet', target: 'helper' }],
  ] as const)('%s quotes the files of the worktree, none that differ', async (name, input) => {
    const mainUtil = join(main, 'src/util.ts');
    const service = join(worktree, 'src/service.ts');
    const saved = [mainUtil, service].map((file) => [file, readFileSync(file, 'utf8')] as const);
    writeFileSync(mainUtil, '// MAIN CHECKOUT ONLY\n');
    writeFileSync(service, `// moved down\n${saved[1]![1]}`);
    try {
      const { out } = await call(name, input);
      expect(out).not.toContain('MAIN CHECKOUT ONLY');
      expect(out).not.toContain('moved down');
      expect(out).not.toContain("return helper('a')");
      expect(out).toMatch(/service\.ts:greet.*file changed since the build: not quoted/);
      if (name !== 'monograph_shortest_path') expect(out).toContain('> 1: export function helper');
    } finally {
      for (const [file, content] of saved) writeFileSync(file, content);
    }
  });

  it('reads monograph resources without creating a database', async () => {
    await readResource('monograph://repo/schema');
    expect(existsSync(dbOf(worktree))).toBe(false);
  });

  it('skips a never-built local database in favour of the shared index', async () => {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const other = join(base, 'wt-empty');
    git(main, 'worktree', 'add', '-q', '-b', 'feature-empty', other);
    closeDb(openDb(dbOf(other)));
    process.env.MONOMIND_CWD = other;
    try {
      const { out } = await call('monograph_impact', { name: 'helper' });
      expect(out).toContain('greet');
      expect(out).toContain('shared index of the main checkout');
    } finally {
      process.env.MONOMIND_CWD = worktree;
    }
  });

  // #880: a database found built is remembered, but only as the file it was.
  it('skips a local database replaced by a never-built one after it was found built', async () => {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const other = join(base, 'wt-replaced');
    git(main, 'worktree', 'add', '-q', '-b', 'feature-replaced', other);
    mkdirSync(join(other, '.monomind'));
    const source = openDb(dbOf(main), { fileMustExist: true });
    try {
      source.exec(`VACUUM INTO '${dbOf(other)}'`);
    } finally {
      closeDb(source);
    }
    process.env.MONOMIND_CWD = other;
    try {
      expect((await call('monograph_impact', { name: 'helper' })).out).not.toContain(
        'shared index',
      );
      for (const suffix of ['', '-wal', '-shm']) rmSync(dbOf(other) + suffix, { force: true });
      closeDb(openDb(dbOf(other)));

      const { out } = await call('monograph_impact', { name: 'helper' });
      expect(out).toContain('greet');
      expect(out).toContain('shared index of the main checkout');
    } finally {
      process.env.MONOMIND_CWD = worktree;
    }
  });
});

describe('read tools with no index anywhere', () => {
  beforeAll(() => {
    process.env.MONOMIND_CWD = bare;
  });

  it.each(READ_CALLS)('%s says so and creates no database', async (name, input) => {
    const { out, isError } = await call(name, input);
    if (name === 'monograph_staleness') expect(out).toContain('No usable monograph index');
    else expect(out).toMatch(NO_INDEX);
    if (name !== 'monograph_staleness' && name !== 'monograph_doctor') expect(isError).toBe(true);
    expect(existsSync(dbOf(bare))).toBe(false);
  });

  it('fails a resource read without creating a database', async () => {
    await expect(readResource('monograph://repo/schema')).rejects.toThrow();
    expect(existsSync(dbOf(bare))).toBe(false);
  });
});
