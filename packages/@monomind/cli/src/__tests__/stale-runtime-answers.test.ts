/**
 * After an upgrade moved the embedding runtime pin, search and tool answers
 * say so: MCP `knowledge_search` and `memory_kg_search`, CLI `doc search` and
 * `memory search`, and `init upgrade`.
 *
 * Real bridge and store in a temp project; the loader and the stale-runtime
 * detection are faked (the checkout itself holds the pinned runtime).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const STALE = {
  name: '@huggingface/transformers' as const,
  wanted: '9.9.9',
  installed: ['4.3.0'],
  dir: '/nowhere/deps',
};

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  loadTransformers: async () => {
    throw new Error('mocked: pin moved');
  },
}));

vi.mock('../utils/stale-runtimes.js', async (orig) => {
  const real = await orig<typeof import('../utils/stale-runtimes.js')>();
  return {
    ...real,
    staleRuntime: (name: string) => (name === STALE.name ? STALE : undefined),
    staleRuntimes: () => [STALE],
    embeddingUnavailableDetail: () => real.staleRuntimeNotice(STALE),
  };
});

import { ingestCommand } from '../commands/doc-ingest.js';
import { searchDocCommand } from '../commands/doc-search.js';
import { initCommand } from '../commands/init.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import { memoryTools } from '../mcp-tools/memory-tools.js';
import type { MCPToolResult } from '../mcp-tools/types.js';
import { shutdownBridge } from '../memory/memory-bridge.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const ORIGINAL_CWD = process.cwd();
const ENV = ['MONOMIND_GLOBAL_BRAIN_DIR', 'MONOMIND_NO_LOCAL_EMBEDDINGS'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mm-stale-answers-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'ops.md'), '# Backups\n\nBackups are kept for a month.\n');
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

async function answer(name: string, input: Record<string, unknown>): Promise<string> {
  const t = [...knowledgeTools, ...memoryTools].find((x) => x.name === name)!;
  const res = (await t.handler(input)) as MCPToolResult & Record<string, unknown>;
  return res.content ? (res.content[0] as { text: string }).text : JSON.stringify(res);
}

/** Everything the command printed, one string. */
async function printed(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const spies = (['writeln', 'printWarning', 'printInfo'] as const).map((m) =>
    vi.spyOn(output, m).mockImplementation(((line?: string) => {
      lines.push(line ?? '');
    }) as never),
  );
  try {
    await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines.join('\n');
}

const ctx = (args: string[], flags: Record<string, unknown> = {}): CommandContext =>
  ({ args, flags: { _: [], ...flags }, cwd: root, interactive: false }) as CommandContext;

describe('answers after the pin moved', () => {
  it('doc ingest says which version is installed and what to run', async () => {
    const out = await printed(() => ingestCommand.action!(ctx(['docs'])));
    expect(out).toContain('4.3.0');
    expect(out).toContain('monomind download-embeddings');
  });

  it('knowledge_search names the reason', async () => {
    const result = JSON.parse(await answer('knowledge_search', { query: 'recover lost data' }));
    const documents = result.retrieval.surfaces.find(
      (s: { surface: string }) => s.surface === 'documents',
    );
    expect(documents.fallbackReason).toBe('no-embedding-model');
    expect(documents.fallbackDetail).toContain('4.3.0');
    expect(documents.fallbackDetail).toContain('monomind download-embeddings');
  });

  it('memory_kg_search names the reason', async () => {
    const text = await answer('memory_kg_search', { query: 'billing' });
    expect(text).toContain('no-embedding-model');
    expect(text).toContain('4.3.0');
    expect(text).toContain('monomind download-embeddings');
  });

  it('doc search prints it', async () => {
    const out = await printed(() => searchDocCommand.action!(ctx([], { query: 'backups' })));
    expect(out).toContain('4.3.0');
    expect(out).toContain('monomind download-embeddings');
  });

  it('init upgrade says the runtime must be downloaded again, and how', async () => {
    const upgrade = initCommand.subcommands!.find((c) => c.name === 'upgrade')!;
    const out = await printed(() => upgrade.action!(ctx([])));
    expect(out).toContain('4.3.0');
    expect(out).toContain('9.9.9');
    expect(out).toContain('monomind download-embeddings');
  });
});
