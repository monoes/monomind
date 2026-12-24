/**
 * Regression tests for cross-review defects 1, 3, 5, 6, and 7 on query-time
 * document metadata filters:
 *  1. `doc list` facets, counts, and empty messages must not leak forbidden docs
 *  3. stale shared-hash duplicates reattribute `§` title before STALE_NOTICE
 *  5. forbidden `highlight:*` and non-doc rows must not starve candidate pools
 *  6. allowed highlights resolve their parent document from `parent:<scope>:`
 *  7. `knowledge_search` retrieval report marks only requested surfaces unsupported
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BRIDGE_EMBEDDING_DIMS, BRIDGE_EMBEDDING_MODEL } from '../memory/memory-bridge-core.js';

const embedState = vi.hoisted(() => ({ cacheDir: '', enabled: false }));
const KEYWORDS = ['crimson', 'saffron', 'quartz', 'cobalt', 'orchid'];

function topicVec(text: string): Float32Array {
  const lower = text.toLowerCase();
  const vec = new Float32Array(BRIDGE_EMBEDDING_DIMS);
  KEYWORDS.forEach((kw, idx) => {
    if (lower.includes(kw)) {
      for (let j = 0; j < 16; j++) vec[idx * 16 + j] += 1.0;
    }
  });
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  if (norm === 0) {
    vec[vec.length - 1] = 1;
    return vec;
  }
  norm = Math.sqrt(norm);
  for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  return vec;
}

function seedFakeModel(cacheDir: string): void {
  for (const rel of [
    'config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'onnx/model_quantized.onnx',
  ]) {
    const p = join(cacheDir, BRIDGE_EMBEDDING_MODEL, rel);
    if (fs.existsSync(p)) continue;
    fs.mkdirSync(dirname(p), { recursive: true });
    fs.writeFileSync(p, '{}');
    if (rel.startsWith('onnx/')) fs.truncateSync(p, 2_000_000);
  }
}

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  transformersCacheDir: () => embedState.cacheDir,
  loadTransformers: async () => {
    if (!embedState.enabled) throw new Error('embedder disabled');
    return {
      env: { cacheDir: embedState.cacheDir },
      pipeline: async () =>
        Object.assign(async (text: string) => ({ data: topicVec(text) }), {
          dispose: async () => {},
        }),
    };
  },
}));

import { listDocCommand } from '../commands/doc-list.js';
import { ingestDocument } from '../knowledge/document-pipeline.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import type { MCPToolResult } from '../mcp-tools/types.js';
import { bridgeSearchEntries, bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const SAVED_CWD = process.cwd();
const SAVED_ENV = {
  MONOMIND_GLOBAL_BRAIN_DIR: process.env.MONOMIND_GLOBAL_BRAIN_DIR,
  MONOMIND_CWD: process.env.MONOMIND_CWD,
  MONOMIND_NO_LOCAL_EMBEDDINGS: process.env.MONOMIND_NO_LOCAL_EMBEDDINGS,
  MONOMIND_RERANKER: process.env.MONOMIND_RERANKER,
  MONOMIND_EMBEDDING_TIER: process.env.MONOMIND_EMBEDDING_TIER,
};

let ROOT = '';
let REAL_ROOT = '';
let ALLOWED_DUP = '';

function writeFile(filePath: string, content: string): string {
  fs.mkdirSync(dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

async function callSearch(input: Record<string, unknown>) {
  const tool = knowledgeTools.find((t) => t.name === 'knowledge_search');
  if (!tool) throw new Error('knowledge_search missing');
  const res = (await tool.handler(input, {} as never)) as MCPToolResult;
  const raw = String(res.content[0].text);
  return { isError: res.isError === true, body: JSON.parse(raw) as Record<string, unknown>, raw };
}

async function runDocList(flags: Record<string, unknown>) {
  const chunks: string[] = [];
  const spy = vi.spyOn(output, 'writeln').mockImplementation((line?: string) => {
    chunks.push(line ?? '');
  });
  try {
    const res = await listDocCommand.action?.({
      args: [],
      flags: { _: [], ...flags },
      cwd: REAL_ROOT,
      interactive: false,
    } as unknown as CommandContext);
    return { res, text: chunks.join('\n') };
  } finally {
    spy.mockRestore();
  }
}

beforeAll(async () => {
  ROOT = fs.mkdtempSync(join(os.tmpdir(), 'mm-filter-defects-'));
  REAL_ROOT = fs.realpathSync(ROOT);
  const globalRoot = join(ROOT, 'global-brain');
  const modelDir = join(ROOT, 'models');
  fs.mkdirSync(join(ROOT, '.monomind'), { recursive: true });
  fs.mkdirSync(globalRoot, { recursive: true });
  embedState.cacheDir = modelDir;
  seedFakeModel(modelDir);

  process.env.MONOMIND_GLOBAL_BRAIN_DIR = globalRoot;
  process.env.MONOMIND_RERANKER = '0';
  delete process.env.MONOMIND_EMBEDDING_TIER;
  delete process.env.MONOMIND_CWD;
  process.chdir(ROOT);

  embedState.enabled = true;
  delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;

  const seed = (rel: string, content: string) =>
    ingestDocument(writeFile(join(ROOT, rel), content), 'shared', REAL_ROOT);

  // Allowed capture WITH an allowed highlight
  writeFile(
    join(ROOT, 'captures/pub-cap/meta.json'),
    JSON.stringify({
      url: 'https://public.example.test/guide',
      canonicalUrl: 'https://public.example.test/guide',
      title: 'Public Guide',
      capturedAt: '2026-09-20T09:00:00.000Z',
      source: 'extension',
      collection: 'public-shelf',
      tags: ['public'],
    }),
  );
  writeFile(
    join(ROOT, 'captures/pub-cap/highlights.json'),
    JSON.stringify({
      version: 1,
      highlights: [
        {
          id: 'hl-pub-1',
          text: 'Orchid reader note ALLOWED_HIGHLIGHT_42',
          anchor: { quote: 'Public guide body' },
        },
      ],
    }),
  );
  await seed('captures/pub-cap/readable.md', '# Public Guide\n\nPublic guide body.\n');

  // Forbidden capture WITH 35 high-scoring highlights (candidate starvation trap) + secret facets
  writeFile(
    join(ROOT, 'captures/sec-cap/meta.json'),
    JSON.stringify({
      url: 'https://secret-vault.internal.test/payroll',
      canonicalUrl: 'https://secret-vault.internal.test/payroll',
      title: 'Executive Payroll Vault',
      capturedAt: '2026-09-21T09:00:00.000Z',
      source: 'monobrowse',
      collection: 'exec-confidential',
      tags: ['top-secret-tag', 'payroll'],
    }),
  );
  const forbiddenHighlights = Array.from({ length: 35 }, (_, i) => ({
    id: `hl-sec-${i}`,
    text: `Crimson saffron report secret highlight ${i} FORBIDDEN_HL_${i}`,
    anchor: { quote: 'Executive payroll summary' },
  }));
  writeFile(
    join(ROOT, 'captures/sec-cap/highlights.json'),
    JSON.stringify({ version: 1, highlights: forbiddenHighlights }),
  );
  await seed('captures/sec-cap/readable.md', '# Executive Payroll\n\nExecutive payroll summary.\n');

  // 35 orphan non-doc rows competing in knowledge:shared
  for (let i = 0; i < 35; i++) {
    await bridgeStoreEntry({
      key: `orphan:crimson-${i}`,
      value: `Crimson saffron report orphan note ${i} FORBIDDEN_ORPHAN_${i}`,
      namespace: 'knowledge:shared',
      generateEmbeddingFlag: true,
      upsert: true,
    });
  }

  // Allowed needle that must survive candidate selection
  await seed('allowed/needle.md', '# Crimson Note\n\nCrimson archive entry ALLOWED_NEEDLE_OK.\n');

  // Duplicate content (no heading) for stale reattribution check
  const dup = 'Quartz deployment checklist applies identically across every cluster node.\n';
  ALLOWED_DUP = writeFile(join(ROOT, 'allowed/cluster-notes.md'), dup);
  await ingestDocument(ALLOWED_DUP, 'shared', REAL_ROOT);
  await seed('forbidden/secret-layoffs-roster.md', dup);
}, 120_000);

afterAll(async () => {
  if (ALLOWED_DUP && fs.existsSync(ALLOWED_DUP)) {
    try {
      fs.chmodSync(ALLOWED_DUP, 0o644);
    } catch {
      /* ignore */
    }
  }
  await shutdownBridge().catch(() => {});
  process.chdir(SAVED_CWD);
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe('defect 1: doc list facets, counts, and empty message fail closed', () => {
  it('excludes forbidden facets and unfiltered total counts in text and json modes', async () => {
    const plain = await runDocList({ path: ['allowed'] });
    expect(plain.text).toContain('2 documents:');
    expect(plain.text).not.toContain('of 5');
    expect(plain.text).not.toContain('secret-vault');

    const withFacets = await runDocList({ path: ['captures/pub-cap'], facets: true });
    expect(withFacets.text).toContain('public.example.test');
    expect(withFacets.text).not.toContain('secret-vault.internal.test');
    expect(withFacets.text).not.toContain('top-secret-tag');
    expect(withFacets.text).not.toContain('exec-confidential');
    expect(withFacets.text).not.toContain('monobrowse');
    expect(withFacets.text).not.toContain('of 5');

    const jsonFacets = await runDocList({ path: ['captures/pub-cap'], facets: true, json: true });
    const parsed = JSON.parse(jsonFacets.text) as {
      rows: unknown[];
      facets: Record<string, Array<{ value: string; count: number }>>;
    };
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.facets.sites).toEqual([{ value: 'public.example.test', count: 1 }]);
    expect(parsed.facets.tags).toEqual([{ value: 'public', count: 1 }]);
    expect(parsed.facets.collections).toEqual([{ value: 'public-shelf', count: 1 }]);
    expect(parsed.facets.sources).toEqual([{ value: 'extension', count: 1 }]);
  });

  it('uses the same empty message whether or not forbidden documents exist', async () => {
    const filteredEmpty = await runDocList({ path: ['does-not-exist'] });
    expect(filteredEmpty.text).not.toContain('No documents indexed');

    // Empty store with a filter should emit the exact same empty message
    const emptyDir = fs.mkdtempSync(join(ROOT, 'empty-proj-'));
    fs.mkdirSync(join(emptyDir, '.monomind'), { recursive: true });
    process.chdir(emptyDir);
    try {
      const emptyStoreFiltered = await runDocList({ path: ['does-not-exist'] });
      expect(emptyStoreFiltered.text).toBe(filteredEmpty.text);
    } finally {
      process.chdir(ROOT);
    }
  });
});

describe('defect 3: stale shared-hash duplicate reattributes title before STALE_NOTICE', () => {
  it('does not leak the forbidden filename in bridgeSearchEntries when allowed copy is stale', async () => {
    fs.chmodSync(ALLOWED_DUP, 0o000);
    try {
      await ingestDocument(ALLOWED_DUP, 'shared', REAL_ROOT);
      const res = await bridgeSearchEntries({
        query: 'quartz deployment checklist',
        namespace: 'knowledge:shared',
        docFilter: { path: ['allowed'] },
        rootDir: REAL_ROOT,
        filterRootDir: REAL_ROOT,
        threshold: 0.05,
      });
      expect(res?.results.length).toBeGreaterThan(0);
      const content = res?.results[0]?.content ?? '';
      expect(content).toContain('[stale:');
      expect(content).toContain('§ cluster notes');
      expect(content).not.toContain('secret layoffs roster');
    } finally {
      fs.chmodSync(ALLOWED_DUP, 0o644);
      await ingestDocument(ALLOWED_DUP, 'shared', REAL_ROOT);
    }
  });
});

describe.each(['semantic', 'keyword'] as const)('defects 5, 6, 7 (%s mode)', (mode) => {
  beforeAll(async () => {
    await shutdownBridge();
    embedState.enabled = mode === 'semantic';
    if (mode === 'semantic') delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  });

  it('defect 5: forbidden highlights and orphan rows do not starve allowed docs out of top-k', async () => {
    const { isError, body, raw } = await callSearch({
      query: 'crimson saffron report',
      paths: ['allowed'],
      limit: 2,
      minScore: 0.05,
    });
    expect(isError).toBe(false);
    expect(body.count as number).toBeGreaterThan(0);
    expect(raw).toContain('ALLOWED_NEEDLE_OK');
    expect(raw).not.toContain('FORBIDDEN_HL_');
    expect(raw).not.toContain('FORBIDDEN_ORPHAN_');
  });

  it('defect 5 (unfiltered parity): unfiltered search still returns non-doc entries', async () => {
    const { isError, raw } = await callSearch({
      query: 'FORBIDDEN_ORPHAN_0',
      surfaces: ['chunks'],
      limit: 10,
      minScore: 0.05,
    });
    expect(isError).toBe(false);
    expect(raw).toContain('FORBIDDEN_ORPHAN_0');
  });

  it('defect 6: returns allowed highlights under path and tag filters while excluding forbidden ones', async () => {
    const byPath = await callSearch({
      query: 'orchid ALLOWED_HIGHLIGHT_42',
      paths: ['captures/pub-cap'],
      limit: 5,
      minScore: 0.05,
    });
    expect(byPath.isError).toBe(false);
    expect(byPath.body.count as number).toBeGreaterThan(0);
    expect(byPath.raw).toContain('ALLOWED_HIGHLIGHT_42');
    expect(byPath.raw).not.toContain('FORBIDDEN_HL_');

    const byTag = await callSearch({
      query: 'orchid ALLOWED_HIGHLIGHT_42',
      tags: ['public'],
      limit: 5,
      minScore: 0.05,
    });
    expect(byTag.isError).toBe(false);
    expect(byTag.body.count as number).toBeGreaterThan(0);
    expect(byTag.raw).toContain('ALLOWED_HIGHLIGHT_42');
    expect(byTag.raw).not.toContain('FORBIDDEN_HL_');
  });

  it('defect 7: reports only requested surfaces in retrieval.requested and retrieval.unsupported', async () => {
    const chunksOnly = await callSearch({
      query: 'crimson archive',
      surfaces: ['chunks'],
      paths: ['allowed'],
      minScore: 0.05,
    });
    const r1 = chunksOnly.body.retrieval as {
      requested: string[];
      unsupported: string[];
      surfaces: Array<{ surface: string; status: string }>;
    };
    expect(r1.requested).not.toContain('memory_graph');
    expect(r1.requested).not.toContain('rules');
    expect(r1.requested).not.toContain('memory');
    expect(r1.unsupported).not.toContain('memory_graph');
    expect(r1.unsupported).not.toContain('rules');
    expect(r1.unsupported).not.toContain('memory');

    const kgOnly = await callSearch({
      query: 'crimson archive',
      surfaces: ['kg'],
      paths: ['allowed'],
    });
    const r2 = kgOnly.body.retrieval as { requested: string[]; unsupported: string[] };
    expect(r2.unsupported).toContain('memory_graph');
    expect(r2.unsupported).not.toContain('rules');
    expect(r2.unsupported).not.toContain('memory');
  });
});
