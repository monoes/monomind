/**
 * #909: every user-facing search is counted — which entries it returned, how
 * often it found nothing and which method ran — and `memory stats` shows it.
 *
 * Real bridge and stores in a temp project, keyword search only.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { searchDocCommand } from '../commands/doc-search.js';
import { memoryCommand } from '../commands/memory.js';
import { ingestDocument } from '../knowledge/document-pipeline.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import { bridgeRecordUsage, bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import { getBackend } from '../memory/memory-bridge-backend.js';
import { recordSearchUsage } from '../memory/search-usage.js';
import type { CommandContext, CommandResult } from '../types.js';

const ORIGINAL_CWD = process.cwd();
let root = '';

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mm-search-usage-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  vi.stubEnv('MONOMIND_GLOBAL_BRAIN_DIR', join(root, 'global-brain'));
  vi.stubEnv('MONOMIND_NO_LOCAL_EMBEDDINGS', '1');
  vi.stubEnv('MONOMIND_CWD', root);
  process.chdir(root);
  const write = (name: string, text: string) => {
    const file = join(root, name);
    writeFileSync(file, text);
    return file;
  };
  await ingestDocument(
    write('runbook.md', '# Runbook\n\nThe rollback procedure is owned by the platform team.\n'),
    'shared',
    root,
  );
  await ingestDocument(
    write('travel.md', '# Travel\n\nThe visa checklist lives with the office manager.\n'),
    'global',
    root,
  );
  await bridgeStoreEntry({
    key: 'deploy-note',
    value: 'Deploys freeze on Friday afternoons.',
    namespace: 'default',
  });
});

afterAll(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function usage(dbPath?: string) {
  const backend = await getBackend(dbPath);
  return (backend as any).searchUsage() as {
    counters: Array<{ surface: string; method: string; searches: number; zeroHits: number }>;
    accessedEntries: number;
  };
}

async function accessCounts(namespace: string, dbPath?: string): Promise<number[]> {
  const backend = await getBackend(dbPath);
  return (backend as any).driver
    .all('SELECT access_count c FROM memory_entries WHERE namespace = ?', [namespace])
    .map((r: { c: number }) => Number(r.c));
}

async function knowledgeSearch(query: string) {
  const tool = knowledgeTools.find((t) => t.name === 'knowledge_search')!;
  const result = (await tool.handler({ query, surfaces: ['chunks'] })) as {
    content: Array<{ text: string }>;
  };
  return JSON.parse(result.content[0].text) as { count: number };
}

async function run(
  command: { action?: (ctx: CommandContext) => Promise<CommandResult | undefined> },
  flags: Record<string, unknown>,
) {
  const ctx = { args: [], flags: { _: [], ...flags }, cwd: root, interactive: false };
  const result = await command.action?.(ctx as unknown as CommandContext);
  if (!result) throw new Error('command returned nothing');
  return result;
}

const sub = (name: string) => memoryCommand.subcommands!.find((c) => c.name === name)!;

describe('search usage', () => {
  it('counts a knowledge_search and the entries it returned, in the store that holds them', async () => {
    expect((await knowledgeSearch('rollback procedure visa checklist')).count).toBe(2);

    expect((await usage()).counters).toEqual([
      { surface: 'knowledge_search', method: 'keyword', searches: 1, zeroHits: 0 },
    ]);
    expect(await accessCounts('knowledge:shared')).toEqual([1]);
    expect(await accessCounts('knowledge:global', '@global')).toEqual([1]);
  });

  it('does not change the ranking weights of a searched entry', async () => {
    const backend = await getBackend();
    const rows = (backend as any).driver.all(
      "SELECT metadata, version FROM memory_entries WHERE namespace = 'knowledge:shared'",
    );
    expect(JSON.parse(rows[0].metadata).frequency_weight).toBeUndefined();
    expect(Number(rows[0].version)).toBe(1);
  });

  it('counts a search that found nothing', async () => {
    expect((await knowledgeSearch('zebra xylophone quartz')).count).toBe(0);

    expect((await usage()).counters).toEqual([
      { surface: 'knowledge_search', method: 'keyword', searches: 2, zeroHits: 1 },
    ]);
  });

  it('counts `doc search` and `memory search`', async () => {
    await run(searchDocCommand, { query: 'rollback procedure', surfaces: 'chunks', json: true });
    await run(sub('search'), { query: 'deploys freeze', namespace: 'default', format: 'json' });

    const surfaces = (await usage()).counters.map((c) => `${c.surface}:${c.searches}`);
    expect(surfaces).toEqual(['doc_search:1', 'knowledge_search:2', 'memory_search:1']);
    expect(await accessCounts('default')).toEqual([1]);
    expect(await accessCounts('knowledge:shared')).toEqual([2]);
  });

  it('counts an access when usage is recorded for an entry', async () => {
    const stored = await bridgeStoreEntry({ key: 'used', value: 'used entry', namespace: 'u' });
    await bridgeRecordUsage({ entryIds: [stored!.id] });
    expect(await accessCounts('u')).toEqual([1]);
  });

  it('never fails a search because the record cannot be written', async () => {
    const backend = (await getBackend()) as any;
    const spy = vi.spyOn(backend, 'recordSearch').mockImplementation(() => {
      throw new Error('mocked: database is locked');
    });
    await expect(recordSearchUsage('doc_search', 'keyword', [])).resolves.toBeUndefined();
    expect((await knowledgeSearch('rollback procedure')).count).toBe(1);
    spy.mockRestore();
  });

  it('shows the totals, the zero-hit rate and the method mix in `memory stats`', async () => {
    const result = await run(sub('stats'), { format: 'json' });
    const data = result.data as {
      searchUsage: {
        searches: number;
        zeroHits: number;
        zeroHitRate: number;
        byMethod: Record<string, number>;
        bySurface: Record<string, number>;
        accessedEntries: number;
      };
    };

    // knowledge_search ×2, doc_search, memory_search; the failed record is lost.
    expect(data.searchUsage).toMatchObject({
      searches: 4,
      zeroHits: 1,
      zeroHitRate: 0.25,
      byMethod: { keyword: 4 },
      bySurface: { knowledge_search: 2, doc_search: 1, memory_search: 1 },
    });
    expect(data.searchUsage.accessedEntries).toBeGreaterThanOrEqual(3);
  });
});
