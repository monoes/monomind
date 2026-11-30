/**
 * An argument the graph cannot honour is refused or explained: unknown and
 * differently cased filter values used to answer "0 (complete)", a wrong
 * filePath or nodeId "No symbol found", and `Class.method` nothing at all.
 * Real repository and build.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allMonographTools } from '../mcp-tools/monograph/index.js';
import type { MCPToolResult } from '../mcp-tools/types.js';

let repo: string;
let prevCwd: string | undefined;

async function call(name: string, input: Record<string, unknown> = {}) {
  const tool = allMonographTools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool not registered: ${name}`);
  const result = (await tool.handler(input, undefined)) as MCPToolResult;
  return {
    isError: result.isError === true,
    out: result.content.map((c) => (c as { text?: string }).text ?? '').join('\n'),
  };
}

beforeAll(async () => {
  prevCwd = process.env.MONOMIND_CWD;
  repo = mkdtempSync(join(tmpdir(), 'mg-args-'));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, '.gitignore'), '.monomind/\n');
  for (const [file, name] of [
    ['repo', 'Repo'],
    ['cache', 'Cache'],
  ]) {
    writeFileSync(
      join(repo, `src/${file}.ts`),
      `export class ${name} {\n  save(value: string): string {\n    return value;\n  }\n}\n`,
    );
  }
  writeFileSync(
    join(repo, 'src/use.ts'),
    "import { Repo } from './repo.js';\n" +
      'export function openStore(): string { return format(new Repo().save("a")); }\n' +
      'export function format(value: string): string { return value; }\n' +
      'export function boot(): string { return openStore(); }\n',
  );
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
  process.env.MONOMIND_CWD = repo;
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
}, 120_000);

afterAll(() => {
  if (prevCwd === undefined) delete process.env.MONOMIND_CWD;
  else process.env.MONOMIND_CWD = prevCwd;
  rmSync(repo, { recursive: true, force: true });
});

describe('filter values', () => {
  it.each([
    ['monograph_neighbors', { name: 'openStore', relationFilter: 'BOGUS' }, 'CALLS'],
    ['monograph_query', { query: 'openStore', label: 'Funtion' }, 'Function'],
    ['monograph_query', { query: 'openStore', mode: 'semantic' }, 'bm25, hybrid'],
    ['monograph_query', { query: 'openStore', scope: 'bogus' }, 'auto, code, docs'],
    ['monograph_context', { name: 'openStore', category: 'bogus' }, 'callers, viaCallers'],
    ['monograph_impact', { name: 'openStore', category: 'bogus' }, 'callers, tests'],
    ['monograph_context', { name: 'openStore', format: 'long' }, 'concise, detailed'],
    ['monograph_dead_code', { categories: ['bogus'] }, 'orphan-files'],
    ['monograph_shortest_path', { source: 'boot', target: 'format', relations: ['CALL'] }, 'CALLS'],
  ])('%s refuses %j and names the accepted values', async (name, input, accepted) => {
    const { out, isError } = await call(name, input);
    expect(isError).toBe(true);
    expect(out).toContain('must be one of');
    expect(out).toContain(accepted);
  });

  it('are read whatever their case', async () => {
    const neighbors = await call('monograph_neighbors', {
      name: 'openStore',
      relationFilter: 'calls',
    });
    expect(neighbors.out).toContain('(CALLS)');
    const query = await call('monograph_query', {
      query: 'openStore',
      label: 'function',
      scope: 'CODE',
      mode: 'BM25',
    });
    expect(query.out).toContain('[Function] openStore');
    const context = await call('monograph_context', { name: 'openStore', category: 'Callers' });
    expect(context.out).toContain('Callers (');
  });

  it.each([
    ['limit', -5],
    ['limit', 0],
    ['limit', 'abc'],
    ['offset', -3],
  ])('refuse %s=%j', async (key, value) => {
    const { out, isError } = await call('monograph_context', { name: 'openStore', [key]: value });
    expect(isError).toBe(true);
    expect(out).toContain(`"${key}" must be a number`);
  });

  it('accept a number given as a string', async () => {
    const { out, isError } = await call('monograph_context', { name: 'openStore', limit: '3' });
    expect(isError).toBe(false);
    expect(out).toContain('Callers (');
  });

  it('refuse a depth below one', async () => {
    expect((await call('monograph_impact', { name: 'openStore', depth: 0 })).isError).toBe(true);
  });

  it.each([
    ['monograph_get_node', 'id', 12],
    ['monograph_context', 'nodeId', 12],
    ['monograph_impact', 'name', ['openStore']],
  ])('%s refuses a %s that is not a string', async (name, key, value) => {
    const { out, isError } = await call(name, { [key]: value });
    expect(isError).toBe(true);
    expect(out).toBe(`${name}: "${key}" must be a string (got ${JSON.stringify(value)}).`);
  });
});

describe('names', () => {
  it.each(['monograph_context', 'monograph_impact', 'monograph_neighbors'])(
    '%s resolves Class.method',
    async (name) => {
      const { out } = await call(name, { name: 'Repo.save' });
      expect(out).toContain('[Method] src/repo.ts:Repo.save');
    },
  );

  it('resolve Class.method as a path end and a node lookup', async () => {
    const path = await call('monograph_shortest_path', {
      source: 'openStore',
      target: 'Repo.save',
    });
    expect(path.out).toContain('src/repo.ts:Repo.save');
    const node = await call('monograph_get_node', { id: 'Cache.save' });
    expect(node.out).toContain('src/cache.ts');
  });

  it.each(['monograph_context', 'monograph_impact', 'monograph_neighbors'])(
    '%s lists same-named definitions by qualified name',
    async (name) => {
      const { out } = await call(name, { name: 'save' });
      expect(out).toContain('[Method] Repo.save  src/repo.ts:2');
      expect(out).toContain('[Method] Cache.save  src/cache.ts:2');
    },
  );

  it.each(['monograph_context', 'monograph_impact', 'monograph_neighbors'])(
    '%s says which argument excluded the definitions',
    async (name) => {
      const path = await call(name, { name: 'openStore', filePath: 'nonexistent.ts' });
      expect(path.out).toContain('No symbol found: openStore');
      expect(path.out).toContain('filePath "nonexistent.ts"');
      expect(path.out).toContain('src/use.ts:2');
      const id = await call(name, { name: 'openStore', nodeId: 'sym_bogus' });
      expect(id.out).toContain('No node has nodeId "sym_bogus"');
      expect(id.out).toContain('src/use.ts:2');
    },
  );
});

describe('filters that exclude everything', () => {
  it('names the pathFilter in impact, without a warning about nothing', async () => {
    const { out } = await call('monograph_impact', { name: 'openStore', pathFilter: 'zzz/no' });
    expect(out).toMatch(/pathFilter "zzz\/no" matches none of: \d+ callers/);
    expect(out).not.toContain('(0), so callers may be missing');
  });

  it('names the pathFilter in context', async () => {
    const { out } = await call('monograph_context', { name: 'openStore', pathFilter: 'zzz/no' });
    expect(out).toMatch(/pathFilter "zzz\/no" matches none of: 1 callers/);
  });

  it('says an asked-for context list is empty', async () => {
    const { out } = await call('monograph_context', { name: 'openStore', category: 'extends' });
    expect(out).toContain('No extends found for this symbol.');
  });

  it('does not call an empty untraced list "no importers"', async () => {
    const { out } = await call('monograph_impact', { name: 'openStore', category: 'importers' });
    expect(out).toContain('No importer without a traced call.');
  });

  it('names the filter that left no neighbor', async () => {
    const byPath = await call('monograph_neighbors', { name: 'openStore', pathFilter: 'zzz/no' });
    expect(byPath.out).toMatch(/pathFilter "zzz\/no" matches none of the \d+ neighbors/);
    expect(byPath.out).not.toContain('(complete)');
    const byRelation = await call('monograph_neighbors', {
      name: 'openStore',
      relationFilter: 'EXTENDS',
    });
    expect(byRelation.out).toMatch(/relationFilter EXTENDS matches none of the \d+ neighbors/);
    expect(byRelation.out).toContain('CALLS');
    expect(byRelation.out).not.toContain('(complete)');
  });

  it('names the query filter that left no result', async () => {
    const label = await call('monograph_query', { query: 'openStore', label: 'Interface' });
    expect(label.out).toContain('No results with label=Interface');
    const scope = await call('monograph_query', { query: 'openStore', scope: 'docs' });
    expect(scope.out).toContain('No results with scope=docs');
  });

  it('names the pathFilter in dead code', async () => {
    const { out } = await call('monograph_dead_code', { pathFilter: 'zzz/no' });
    expect(out).toContain('pathFilter \\"zzz/no\\" matches none');
  });
});
