/**
 * Fact supersession through the public surfaces (#905): the memory_kg_* and
 * knowledge_search MCP tools, memory_context-synthesize, and the CLI memory
 * commands. Real SQLite backend in keyword mode, in a temporary project.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { exportCommand } from '../commands/memory-transfer.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import { memoryKgIngest, memoryKgRollback, memoryKgSearch } from '../mcp-tools/memory-kg-tools.js';
import type { MCPTool } from '../mcp-tools/types.js';
import { bridgeContextSynthesize, shutdownBridge } from '../memory/memory-bridge.js';
import type { KgSearchResult } from '../memory/memory-kg.js';

const ENV = ['MONOMIND_NO_LOCAL_EMBEDDINGS', 'MONOMIND_MEMORY_PATH'] as const;
const prior = ENV.map((name) => process.env[name]);
const ROOT = mkdtempSync(join(tmpdir(), 'kg-surfaces-'));

beforeAll(async () => {
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  process.env.MONOMIND_MEMORY_PATH = join(ROOT, 'store');
  await shutdownBridge();
});

afterAll(async () => {
  await shutdownBridge();
  rmSync(ROOT, { recursive: true, force: true });
  ENV.forEach((name, i) => {
    if (prior[i] === undefined) delete process.env[name];
    else process.env[name] = prior[i];
  });
});

const call = async <T>(tool: MCPTool, params: Record<string, unknown>): Promise<T> =>
  (await tool.handler(params, {} as never)) as T;

type Ingest = {
  success: boolean;
  superseded?: unknown[];
  closuresRefused?: string[];
  rejected?: { field: string; index: number; reason: string }[];
};

const edge = (target: string, extra: Record<string, unknown> = {}) => ({
  source: 'Billing',
  relation: 'primary_database',
  target,
  ...extra,
});

const targets = async (extra: Record<string, unknown> = {}) =>
  (await call<KgSearchResult>(memoryKgSearch, { query: 'Billing', ...extra })).triplets
    .map((t) => t.target)
    .sort();

describe('memory_kg_ingest and memory_kg_search', () => {
  it('supersedes, reads history and asOf, and rolls back', async () => {
    await call(memoryKgIngest, {
      edges: [edge('MySQL', { singleValued: true })],
      originRef: 'mcp:1',
    });
    const between = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    const res = await call<Ingest>(memoryKgIngest, {
      edges: [edge('PostgreSQL', { singleValued: true })],
      originRef: 'mcp:2',
    });
    expect(res.superseded).toHaveLength(1);

    expect(await targets()).toEqual(['PostgreSQL']);
    expect(await targets({ includeHistory: true })).toEqual(['MySQL', 'PostgreSQL']);
    expect(await targets({ asOf: between })).toEqual(['MySQL']);
  });

  it('leaves the closed fact out of context synthesis', async () => {
    const synthesized = await bridgeContextSynthesize({
      query: 'Billing primary_database MySQL PostgreSQL',
      maxEntries: 20,
    });
    expect(synthesized.context).toContain('Billing primary_database PostgreSQL');
    expect(synthesized.context).not.toContain('Billing primary_database MySQL');
  });

  it('shows it in knowledge_search only with includeSuperseded', async () => {
    const tool = knowledgeTools.find((t) => t.name === 'knowledge_search') as MCPTool;
    const text = async (extra: Record<string, unknown>) => {
      const res = await call<{ content: { text: string }[] }>(tool, {
        query: 'Billing database',
        surfaces: ['kg'],
        ...extra,
      });
      return res.content[0].text;
    };
    expect(await text({})).not.toContain('MySQL');
    expect(await text({ includeSuperseded: true })).toContain('MySQL');
  });

  it('exports closed facts only with --include-history', async () => {
    const files = async (name: string, flags: Record<string, unknown>) => {
      const out = join(ROOT, name);
      await exportCommand.action?.({
        flags: { output: out, format: 'okf', namespace: 'kg:edges', ...flags },
        args: [],
      } as never);
      const dir = join(out, 'kg:edges');
      return existsSync(dir) ? readdirSync(dir).length : 0;
    };
    expect(await files('current', {})).toBe(1);
    expect(await files('all', { 'include-history': true })).toBe(2);
  });

  it('reopens the fact on memory_kg_rollback', async () => {
    await call(memoryKgRollback, { originRef: 'mcp:2' });
    expect(await targets()).toEqual(['MySQL']);
  });

  it('invalidates on request', async () => {
    const res = await call<Ingest>(memoryKgIngest, {
      invalidate: [edge('MySQL')],
      originRef: 'mcp:3',
    });
    expect(res).toMatchObject({ success: true });
    expect(res.superseded).toHaveLength(1);
    expect(await targets()).toEqual([]);
    await call(memoryKgRollback, { originRef: 'mcp:3' });
    expect(await targets()).toEqual(['MySQL']);
  });

  it('does not let extracted raw text close anything', async () => {
    const res = await call<Ingest>(memoryKgIngest, {
      rawText: 'Billing no longer uses MySQL.',
      invalidate: [edge('MySQL')],
      originRef: 'mcp:4',
    });
    expect(res.closuresRefused).toHaveLength(1);
    expect(await targets({ query: 'Billing MySQL' })).toContain('MySQL');
  });

  it('rejects malformed supersession fields before any write', async () => {
    const res = await call<Ingest>(memoryKgIngest, {
      edges: [
        edge('SQLite', { singleValued: 'yes' }),
        edge('SQLite', { qualifier: 7 }),
        edge('SQLite', { supersedes: [{ source: 'Billing' }] }),
        edge('SQLite', { supersedes: 'MySQL' }),
      ],
      invalidate: [{ source: 'Billing', relation: 'free text, not a label!', target: 'MySQL' }],
      originRef: 'mcp:5',
    });
    expect(res.success).toBe(false);
    expect(res.rejected?.map((r) => `${r.field}:${r.index}`)).toEqual([
      'edges:0',
      'edges:1',
      'edges:2',
      'edges:3',
      'invalidate:0',
    ]);
    expect(await targets()).not.toContain('SQLite');
  });

  it('rejects an asOf that is not a time', async () => {
    const res = await call<{ success: boolean; error?: string }>(memoryKgSearch, {
      query: 'Billing',
      asOf: 'last tuesday-ish',
    });
    expect(res).toMatchObject({ success: false });
    expect(res.error).toContain('asOf');
  });
});
