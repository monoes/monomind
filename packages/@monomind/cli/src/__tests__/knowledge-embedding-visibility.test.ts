/**
 * #894: when no embedding model loads, every surface says so. Document search
 * reports `keyword` / `no-embedding-model` (MCP and CLI), and both ingest paths
 * report how many chunks were stored without vectors.
 *
 * Real bridge and store in a temp project; the runtime is a fake that either
 * fails to load the model or embeds deterministically.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ modelLoads: false }));

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  loadTransformers: async () => ({
    pipeline: async () => {
      if (!runtime.modelLoads) throw new Error('mocked: no embedding model');
      return async () => ({ data: new Float32Array([1, 0, 0, 0]) });
    },
  }),
}));

import { ingestCommand } from '../commands/doc-ingest.js';
import { searchDocCommand } from '../commands/doc-search.js';
import { combineSearchMethods } from '../knowledge/search-method.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import type { MCPToolResult } from '../mcp-tools/types.js';
import { shutdownBridge } from '../memory/memory-bridge.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const ORIGINAL_CWD = process.cwd();
const ENV = ['MONOMIND_GLOBAL_BRAIN_DIR', 'MONOMIND_NO_LOCAL_EMBEDDINGS'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mm-visibility-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  mkdirSync(join(root, 'docs'));
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(root, 'global-brain');
  delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  process.chdir(root);
});

afterAll(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

function doc(name: string, topic: string): string {
  const path = join(root, 'docs', name);
  writeFileSync(path, `# ${topic}\n\nThe ${topic} procedure is owned by the platform team.\n`);
  return path;
}

async function tool(name: string, input: Record<string, unknown>) {
  const t = knowledgeTools.find((x) => x.name === name)!;
  const res = (await t.handler(input)) as MCPToolResult;
  return JSON.parse((res.content[0] as { text: string }).text);
}

const documentsSurface = (r: { retrieval: { surfaces: Array<{ surface: string }> } }) =>
  r.retrieval.surfaces.find((s) => s.surface === 'documents') as
    | { method?: string; fallbackReason?: string }
    | undefined;

/** Everything the command printed, one string. */
async function printed(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const spies = (['writeln', 'printWarning', 'printInfo'] as const).map((m) =>
    vi.spyOn(output, m).mockImplementation((s?: string) => void lines.push(String(s ?? ''))),
  );
  try {
    await run();
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return lines.join('\n');
}

const cli = (args: string[], flags: Record<string, unknown> = {}) =>
  ({ args, flags, cwd: root }) as unknown as CommandContext;

describe('without an embedding model', () => {
  it('knowledge_ingest reports the chunks stored without vectors (file)', async () => {
    const r = await tool('knowledge_ingest', { path: doc('rollback.md', 'rollback') });
    expect(r.success).toBe(true);
    expect(r.chunksIndexed).toBeGreaterThan(0);
    expect(r.unembeddedChunks).toBe(r.chunksIndexed);
    expect(r.warning).toMatch(new RegExp(`stored ${r.chunksIndexed} chunks? without vectors`));
  });

  it('knowledge_ingest of an already indexed file still reports its unembedded chunks (#894)', async () => {
    const path = doc('rollback.md', 'rollback');
    const first = await tool('knowledge_ingest', { path });
    const again = await tool('knowledge_ingest', { path });
    expect(again.skipped).toBe(true);
    expect(again.unembeddedChunks).toBe(first.chunksIndexed);
    expect(again.warning).toContain('without vectors');
  });

  it('knowledge_ingest reports the count for a directory', async () => {
    doc('failover.md', 'failover');
    const r = await tool('knowledge_ingest', { path: join(root, 'docs') });
    expect(r.unembeddedChunks).toBe(r.totalChunks);
    expect(r.totalChunks).toBeGreaterThan(0);
    expect(r.warning).toContain('without vectors');
  });

  it('doc ingest warns', async () => {
    const path = doc('backup.md', 'backup');
    const text = await printed(() => ingestCommand.action!(cli([path])));
    expect(text).toMatch(/stored \d+ chunks? without vectors/);
  });

  it('knowledge_search reports keyword for documents', async () => {
    const r = await tool('knowledge_search', { query: 'rollback procedure', surfaces: ['chunks'] });
    expect(r.count).toBeGreaterThan(0);
    expect(documentsSurface(r)).toMatchObject({
      method: 'keyword',
      fallbackReason: 'no-embedding-model',
    });
  });

  it('doc search says it ran on keywords, and why', async () => {
    const text = await printed(() =>
      searchDocCommand.action!(cli([], { query: 'rollback procedure', surfaces: 'chunks' })),
    );
    expect(text).toContain('keyword');
    expect(text).toContain('monomind download-embeddings');
  });

  it('doc search --json carries the method on each excerpt', async () => {
    const text = await printed(() =>
      searchDocCommand.action!(
        cli([], { query: 'rollback procedure', surfaces: 'chunks', json: true }),
      ),
    );
    expect(JSON.parse(text)[0]).toMatchObject({
      searchMethod: 'keyword',
      fallbackReason: 'no-embedding-model',
    });
  });
});

describe('once the model loads', () => {
  it('ingest reports nothing unembedded, and remove + ingest embeds an old document', async () => {
    runtime.modelLoads = true;
    await shutdownBridge(); // the model loads once per process: start over
    const path = join(root, 'docs', 'rollback.md');
    const { removeDocument } = await import('../knowledge/document-pipeline.js');
    await removeDocument(path, 'shared', root);
    const r = await tool('knowledge_ingest', { path });
    expect(r.chunksIndexed).toBeGreaterThan(0);
    expect(r.unembeddedChunks).toBe(0);
    expect(r.warning).toBeUndefined();
  });

  it('knowledge_search reports semantic for documents', async () => {
    const r = await tool('knowledge_search', { query: 'rollback procedure', surfaces: ['chunks'] });
    expect(documentsSurface(r)?.method).toBe('semantic');
    expect(documentsSurface(r)?.fallbackReason).toBeUndefined();
  });
});

describe('combineSearchMethods', () => {
  const keyword = (fallbackReason: string) => ({
    searchMethod: 'keyword-fallback',
    fallbackReason,
  });

  it('is semantic when any store searched semantically', () => {
    expect(
      combineSearchMethods([keyword('no-semantic-matches'), { searchMethod: 'semantic' }]),
    ).toEqual({ searchMethod: 'semantic' });
  });

  it('prefers the reason the user can act on', () => {
    expect(
      combineSearchMethods([keyword('no-semantic-matches'), keyword('no-embedding-model'), null]),
    ).toEqual({ searchMethod: 'keyword-fallback', fallbackReason: 'no-embedding-model' });
  });

  it('is empty when nothing ran', () => {
    expect(combineSearchMethods([null, undefined])).toEqual({});
  });
});
