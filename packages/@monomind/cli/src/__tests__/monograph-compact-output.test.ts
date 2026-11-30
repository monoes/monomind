/**
 * #882: monograph listings show a bounded, production-first page with totals
 * and a way to the rest, address symbols as `path:Qualified.Name`, resolve
 * names in path queries, and reject missing arguments by name.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MCPTool } from '../mcp-tools/types.js';

vi.mock('../mcp-tools/monograph/semantic.js', () => ({
  getEmbedder: async () => null,
  semanticModelAvailable: async () => false,
  semanticEmbedder: async () => null,
  triggerBackgroundEmbed: () => false,
}));

const PRODUCTION_CALLERS = 60;
const TEST_CALLERS = 11;
const pad = (n: number): string => String(n).padStart(2, '0');

function files(): Record<string, string> {
  const out: Record<string, string> = {
    'src/hub.ts': 'export function formatRecord(value: string): string {\n  return value;\n}\n',
    'src/store.ts':
      'export function openStore(): number {\n  return 1;\n}\n\n' +
      'export class Store {\n  save(): number {\n    return openStore();\n  }\n}\n',
    'src/chain.ts':
      "import { openStore } from './store.js';\n\n" +
      'export function startBuild(): number {\n  return lockedBuild();\n}\n\n' +
      'function lockedBuild(): number {\n  return openStore();\n}\n',
    'src/twin-a.ts': 'export function twin(): number {\n  return 1;\n}\n',
    'src/twin-b.ts': 'export function twin(): number {\n  return 2;\n}\n',
    // Reached only by a re-export through a barrel that is not an index file.
    'src/reexported.ts': 'export function onlyReExported(): number {\n  return 1;\n}\n',
    'src/public.ts': "export * from './reexported.js';\n",
    // Reached only by import(); the type import hides that behind a static edge.
    'src/lazy.ts':
      'export type Lazy = number;\nexport function onlyLazy(): Lazy {\n  return 1;\n}\n',
    'src/loader.ts':
      "import type { Lazy } from './lazy.js';\n\n" +
      'export async function load(): Promise<Lazy> {\n' +
      "  const mod = await import('./lazy.js');\n  return Object.keys(mod).length;\n}\n",
    'src/named.ts': 'export function onlyNamed(): number {\n  return 1;\n}\n',
    'src/registry.ts': "export const handlers: string[] = ['onlyNamed'];\n",
    'src/unused.ts': Array.from(
      { length: 80 },
      (_, n) => `export function neverUsed${pad(n)}(): number {\n  return ${n};\n}\n`,
    ).join('\n'),
    'src/shape.ts': 'export interface Shape {\n  area(): number;\n}\n',
    'src/square.ts':
      "import type { Shape } from './shape.js';\n\n" +
      'export class Square implements Shape {\n  area(): number {\n    return 1;\n  }\n}\n',
    '.gitignore': '.monomind/\n',
  };
  for (let n = 0; n < PRODUCTION_CALLERS; n++) {
    out[`src/callers/c${pad(n)}.ts`] =
      "import { formatRecord } from '../hub.js';\n\n" +
      `export function use${pad(n)}(): string {\n  return formatRecord('${n}');\n}\n`;
  }
  // Named to sort before `src/`: only the ranking can put them last.
  for (let n = 0; n < TEST_CALLERS; n++) {
    out[`__tests__/a${pad(n)}.test.ts`] =
      "import { formatRecord } from '../src/hub.js';\n\n" +
      `export function check${pad(n)}(): string {\n  return formatRecord('t');\n}\n`;
  }
  return out;
}

describe('monograph compact output', () => {
  let root: string;
  let tools: MCPTool[];

  async function call(name: string, input: Record<string, unknown> = {}) {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`tool not registered: ${name}`);
    const result = (await tool.handler(input, undefined)) as {
      content: { text: string }[];
      isError?: boolean;
    };
    return { text: result.content[0]!.text, isError: result.isError === true };
  }

  const dead = async (input: Record<string, unknown> = {}) => {
    const { text } = await call('monograph_dead_code', input);
    return { text, data: JSON.parse(text) as Record<string, any> };
  };

  /** The lines of one `Title (…):` section. */
  function section(text: string, title: string): string[] {
    const lines = text.split('\n');
    const start = lines.findIndex((l) => l.startsWith(`${title} (`));
    if (start < 0) return [];
    const end = lines.findIndex((l, i) => i > start && !l.startsWith('  '));
    return lines.slice(start + 1, end < 0 ? undefined : end).filter((l) => /^ {2}\S*\s*\[/.test(l));
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mg-compact-'));
    for (const [file, text] of Object.entries(files())) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    vi.stubEnv('MONOMIND_CWD', root);
    const { buildAsync } = await import('@monoes/monograph');
    await buildAsync(root, { codeOnly: true, onProgress: () => {} });
    tools = (await import('../mcp-tools/monograph/index.js')).allMonographTools;
  }, 120_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  describe('dead_code', () => {
    it('stays under 8,000 characters and says how to get the rest', async () => {
      const { text, data } = await dead();
      expect(text.length).toBeLessThan(8_000);
      const found = data['dead-functions'];
      expect(found.count).toBeGreaterThanOrEqual(80);
      expect(found.candidates.length).toBeLessThanOrEqual(30);
      expect(found.candidates.length).toBeGreaterThan(5);
      expect(found.more).toMatch(
        new RegExp(`^${found.count - found.candidates.length} more: .*offset=`),
      );
      expect(found.candidates[0]).toEqual({
        id: expect.stringMatching(/^src\/[\w./-]+:\w+$/),
        lines: expect.stringMatching(/^L\d+-\d+$/),
        source: expect.stringContaining('export function'),
      });
    });

    it('pages one category and narrows by path', async () => {
      const input = { categories: ['dead-functions'], pathFilter: 'src/unused.ts' };
      const first = (await dead(input)).data['dead-functions'];
      const next = (await dead({ ...input, offset: first.candidates.length })).data[
        'dead-functions'
      ];
      expect(first.count).toBe(80);
      expect(next.count).toBe(80);
      expect(next.candidates[0].id).not.toBe(first.candidates[0].id);
      const all = (await dead({ ...input, limit: 100 })).data['dead-functions'];
      expect(all.candidates).toHaveLength(80);
      expect(all.more).toBeUndefined();
    });

    it('drops re-exported and dynamically imported code', async () => {
      const { data } = await dead({ limit: 200 });
      const ids = JSON.stringify(data);
      expect(ids).toContain('neverUsed00');
      expect(ids).not.toContain('onlyReExported');
      expect(ids).not.toContain('onlyLazy');
      const orphans = JSON.stringify(data['orphan-files']);
      expect(orphans).not.toContain('src/reexported.ts');
      expect(orphans).not.toContain('src/lazy.ts');
    });

    it('marks a symbol named elsewhere as low confidence, listed after the others', async () => {
      const { data } = await dead({ categories: ['dead-functions'], limit: 200 });
      const candidates = data['dead-functions'].candidates as { id: string; confidence?: string }[];
      const named = candidates.findIndex((c) => c.id === 'src/named.ts:onlyNamed');
      expect(candidates[named]!.confidence).toBe('low: named in 1 other file');
      const unused = candidates.findIndex((c) => c.id === 'src/unused.ts:neverUsed00');
      expect(candidates[unused]!.confidence).toBeUndefined();
      expect(unused).toBeLessThan(named);
    });

    it('adds node ids and referencing files in the detailed format', async () => {
      const { data } = await dead({ pathFilter: 'src/named.ts', format: 'detailed' });
      expect(data['dead-functions'].candidates[0]).toMatchObject({
        nodeId: expect.stringMatching(/^sym_/),
        referencedBy: ['src/registry.ts'],
      });
    });
  });

  describe('context', () => {
    it('shows 50 of 71 callers, production first, with ids, lines and the call', async () => {
      const { text } = await call('monograph_context', { name: 'formatRecord' });
      expect(text).toContain('Callers (50 of 71, production first):');
      const callers = section(text, 'Callers');
      expect(callers).toHaveLength(50);
      expect(callers.filter((l) => l.includes('__tests__'))).toEqual([]);
      expect(callers[0]).toBe(
        "  [Function] src/callers/c00.ts:use00  L3-5  > 4: return formatRecord('0');",
      );
      expect(text).toContain('… 21 more: category=callers offset=50');
    });

    it('pages one list, tests last', async () => {
      const { text } = await call('monograph_context', {
        name: 'formatRecord',
        category: 'callers',
        offset: 50,
      });
      expect(text).toContain('Callers (21 of 71, from offset 50, production first):');
      const callers = section(text, 'Callers');
      expect(callers.slice(0, 10).filter((l) => l.includes('__tests__'))).toEqual([]);
      expect(callers.slice(10).filter((l) => l.includes('__tests__'))).toHaveLength(11);
      expect(text).not.toContain('Callees');
    });

    it('narrows by path', async () => {
      const { text } = await call('monograph_context', {
        name: 'formatRecord',
        pathFilter: 'c0',
      });
      expect(text).toContain('Callers (10):');
    });

    it('lists what implements an interface, and what a class implements', async () => {
      const shape = (await call('monograph_context', { name: 'Shape' })).text;
      expect(section(shape, 'Implemented by')).toEqual([
        expect.stringContaining('src/square.ts:Square'),
      ]);
      const square = (await call('monograph_context', { name: 'Square' })).text;
      expect(section(square, 'Implements')).toEqual([
        expect.stringContaining('src/shape.ts:Shape'),
      ]);
    });

    it('accepts a path:Qualified.Name id as name or nodeId', async () => {
      for (const input of [
        { name: 'src/store.ts:Store.save' },
        { name: 'save', nodeId: 'src/store.ts:Store.save' },
      ]) {
        const { text } = await call('monograph_context', input);
        expect(text.split('\n')[0]).toBe(
          '[Method] src/store.ts:Store.save  L6-8  > 6: save(): number {',
        );
      }
    });
  });

  describe('impact', () => {
    it('lists production callers first and pages them', async () => {
      const { text } = await call('monograph_impact', { name: 'formatRecord' });
      expect(text).toContain('Callers (71, showing 30, production first):');
      const callers = text.split('\n').filter((l) => /\[depth \d+\]$/.test(l));
      expect(callers).toHaveLength(30);
      expect(callers.filter((l) => l.includes('__tests__'))).toEqual([]);
      expect(text).toContain('… 41 more: category=callers offset=30');
      const rest = await call('monograph_impact', {
        name: 'formatRecord',
        category: 'callers',
        offset: 60,
      });
      expect(rest.text).toContain('Callers (71, showing 11 from offset 60, production first):');
      expect(rest.text).toContain('__tests__/a10.test.ts:check10');
    });
  });

  describe('neighbors', () => {
    it('includes inbound edges by default, with totals per direction', async () => {
      const { text } = await call('monograph_neighbors', { name: 'openStore' });
      // chain.ts:lockedBuild and Store.save call it; its file contains it.
      expect(text).toMatch(/^ {2}← \[Function\] src\/chain\.ts:lockedBuild .*\(CALLS\)/m);
      expect(text).toMatch(/^ {2}← \[Method\] src\/store\.ts:Store\.save .*\(CALLS\)/m);
      expect(text).toMatch(/Neighbors: \d+ \(complete\)/);
    });

    it('says how many of each direction are left', async () => {
      const { text } = await call('monograph_neighbors', { name: 'formatRecord' });
      expect(text).toMatch(/Neighbors: \d+ of \d+ \(outbound 0 of 0, inbound 30 of \d+\)/);
      expect(text).toMatch(/… \d+ more: offset=30, or narrow with relationFilter or pathFilter/);
      expect(text.split('\n').filter((l) => l.includes('__tests__'))).toEqual([]);
    });
  });

  describe('shortest_path', () => {
    it('finds the 2-hop path between names and labels the hops', async () => {
      const { text } = await call('monograph_shortest_path', {
        source: 'startBuild',
        target: 'openStore',
      });
      expect(text.split('\n').slice(0, 4)).toEqual([
        'Path (2 hops):',
        '  [Function] src/chain.ts:startBuild  L3-5  > 4: return lockedBuild();',
        '  --CALLS--> [Function] src/chain.ts:lockedBuild  L7-9  > 8: return openStore();',
        '  --CALLS--> [Function] src/store.ts:openStore  L1-3',
      ]);
    });

    it('returns candidates for an ambiguous name', async () => {
      const { text } = await call('monograph_shortest_path', {
        source: 'twin',
        target: 'openStore',
      });
      expect(text).toContain('source "twin" matches 2 definitions');
      expect(text).toContain('src/twin-a.ts:twin');
      expect(text).toContain('src/twin-b.ts:twin');
    });

    it('follows only the relations asked for', async () => {
      const { text } = await call('monograph_shortest_path', {
        source: 'startBuild',
        target: 'openStore',
        relations: ['IMPORTS'],
      });
      expect(text).toContain('No path found from startBuild to openStore');
    });

    it('names a symbol it cannot find', async () => {
      const { text } = await call('monograph_shortest_path', {
        source: 'startBuild',
        target: 'nothingHere',
      });
      expect(text).toContain('No symbol found for target: nothingHere');
    });
  });

  describe('arguments', () => {
    it.each([
      ['monograph_api_impact', 'routePath'],
      ['monograph_get_node', 'id'],
      ['monograph_community', 'id'],
      ['monograph_context', 'name'],
      ['monograph_impact', 'name'],
      ['monograph_neighbors', 'name'],
      ['monograph_shortest_path', 'source'],
      ['monograph_query', 'query'],
    ])('%s names the missing argument', async (tool, argument) => {
      const { text, isError } = await call(tool);
      expect(isError).toBe(true);
      expect(text).toContain(`${tool} needs "${argument}"`);
      expect(text).not.toContain('undefined');
    });
  });

  describe('stats', () => {
    it('leaves the per-file build record out', async () => {
      const { openDb, closeDb } = await import('@monoes/monograph');
      const db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
      db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)').run(
        'build_worktree',
        JSON.stringify({ files: { 'src/hub.ts': 'f'.repeat(5_000) } }),
      );
      closeDb(db);
      const { text } = await call('monograph_stats');
      expect(text).toContain('Monograph index stats:');
      expect(text).not.toContain('build_worktree');
      expect(text.length).toBeLessThan(2_000);
    });
  });

  describe('community and routes', () => {
    it('pages a community', async () => {
      const { openDb, closeDb } = await import('@monoes/monograph');
      const db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
      const largest = db
        .prepare(
          'SELECT community_id AS id, COUNT(*) AS n FROM nodes WHERE community_id IS NOT NULL GROUP BY 1 ORDER BY n DESC LIMIT 1',
        )
        .get() as { id: number; n: number };
      closeDb(db);
      expect(largest.n).toBeGreaterThan(30);
      const { text } = await call('monograph_community', { id: largest.id });
      expect(text.split('\n')[0]).toBe(
        `Community ${largest.id} (30 of ${largest.n}, production first):`,
      );
      expect(text).toContain(`… ${largest.n - 30} more: offset=30`);
    });
  });
});
