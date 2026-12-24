/**
 * End-to-end leak and candidate-selection tests for query-time metadata
 * filters (`paths`, `tags`, CLI `--path`) across:
 *  - keyword mode and semantic (vector) mode
 *  - duplicate content across allowed and forbidden paths (with & without `#` heading)
 *  - superseded versions (`includeSuperseded: true`)
 *  - project store and global store
 *  - suppression of non-document surfaces (kg, rules, memory) with report
 *  - narrow filter over a large store (filtering inside candidate selection)
 *  - CLI `doc search --path` and `doc list --path`
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BRIDGE_EMBEDDING_DIMS, BRIDGE_EMBEDDING_MODEL } from '../memory/memory-bridge-core.js';

const embedState = vi.hoisted(() => ({ cacheDir: '', enabled: false }));
const DIMS = BRIDGE_EMBEDDING_DIMS;
const KEYWORDS = [
  'zephyr',
  'quartz',
  'cobalt',
  'amber',
  'obsidian',
  'crimson',
  'vermilion',
  'saffron',
  'indigo',
  'marigold',
];

function topicVec(text: string): Float32Array {
  const lower = text.toLowerCase();
  const vec = new Float32Array(DIMS);
  KEYWORDS.forEach((kw, idx) => {
    if (lower.includes(kw)) {
      for (let j = 0; j < 16; j++) vec[idx * 16 + j] += 1.0;
    }
  });
  let norm = 0;
  for (let i = 0; i < DIMS; i++) norm += vec[i] * vec[i];
  if (norm === 0) {
    vec[DIMS - 1] = 1;
    return vec;
  }
  norm = Math.sqrt(norm);
  for (let i = 0; i < DIMS; i++) vec[i] /= norm;
  return vec;
}

function seedFakeModel(cacheDir: string): void {
  const model = BRIDGE_EMBEDDING_MODEL;
  for (const rel of [
    'config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'onnx/model_quantized.onnx',
  ]) {
    const p = join(cacheDir, model, rel);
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
    if (!embedState.enabled) throw new Error('embedder disabled for keyword test');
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
import { searchDocCommand } from '../commands/doc-search.js';
import { ingestDocument } from '../knowledge/document-pipeline.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import type { MCPToolResult } from '../mcp-tools/types.js';
import { bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import { kgIngest } from '../memory/memory-kg.js';
import type { CommandContext } from '../types.js';

const SAVED_CWD = process.cwd();
const SAVED_ENV = {
  MONOMIND_GLOBAL_BRAIN_DIR: process.env.MONOMIND_GLOBAL_BRAIN_DIR,
  MONOMIND_CWD: process.env.MONOMIND_CWD,
  MONOMIND_DOC_KEEP_VERSIONS: process.env.MONOMIND_DOC_KEEP_VERSIONS,
  MONOMIND_NO_LOCAL_EMBEDDINGS: process.env.MONOMIND_NO_LOCAL_EMBEDDINGS,
  MONOMIND_RERANKER: process.env.MONOMIND_RERANKER,
  MONOMIND_EMBEDDING_TIER: process.env.MONOMIND_EMBEDDING_TIER,
};

let ROOT = '';
let REAL_ROOT = '';
let GLOBAL_ROOT = '';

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

beforeAll(async () => {
  ROOT = fs.mkdtempSync(join(os.tmpdir(), 'mm-filter-leaks-'));
  REAL_ROOT = fs.realpathSync(ROOT);
  GLOBAL_ROOT = join(ROOT, 'global-brain');
  const modelDir = join(ROOT, 'models');
  fs.mkdirSync(join(ROOT, '.monomind'), { recursive: true });
  fs.mkdirSync(GLOBAL_ROOT, { recursive: true });
  embedState.cacheDir = modelDir;
  seedFakeModel(modelDir);

  process.env.MONOMIND_GLOBAL_BRAIN_DIR = GLOBAL_ROOT;
  process.env.MONOMIND_DOC_KEEP_VERSIONS = '2';
  process.env.MONOMIND_RERANKER = '0';
  delete process.env.MONOMIND_EMBEDDING_TIER;
  delete process.env.MONOMIND_CWD;
  process.chdir(ROOT);

  embedState.enabled = true;
  delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;

  const seed = (rel: string, content: string, scope = 'shared', base = ROOT) =>
    ingestDocument(writeFile(join(base, rel), content), scope, REAL_ROOT);

  // 1. Allowed vs forbidden + sibling prefix trap (`allowed-private` vs `allowed`)
  await seed(
    'allowed/public-guide.md',
    '# Public Guide\n\nThe zephyr release schedule is published every Monday.\n',
  );
  await seed(
    'forbidden/executive-memo.md',
    '# Executive Memo\n\nThe zephyr acquisition secret code is FORBIDDEN_ALPHA_999.\n',
  );
  await seed(
    'allowed-private/salary-band.md',
    '# Salary Band\n\nThe zephyr compensation secret is FORBIDDEN_TRAP_888.\n',
  );

  // 2. Identical content (NO heading, so enrichment uses filename): allowed first, forbidden second
  const dupContent = 'Quartz deployment checklist applies identically across every cluster node.\n';
  await seed('allowed/cluster-notes.md', dupContent);
  await seed('forbidden/secret-layoffs-roster.md', dupContent);

  // 3. Tagged captures + forbidden highlight row in `knowledge:shared`
  writeFile(
    join(ROOT, 'captures/pub-cap/meta.json'),
    JSON.stringify({
      url: 'https://public.example.test/cobalt',
      canonicalUrl: 'https://public.example.test/cobalt',
      title: 'Public Cobalt Spec',
      capturedAt: '2026-09-20T09:00:00.000Z',
      source: 'extension',
      tags: ['public', 'spec'],
    }),
  );
  await seed(
    'captures/pub-cap/readable.md',
    '# Public Cobalt Spec\n\nCobalt protocol uses standard TLS transport.\n',
  );
  writeFile(
    join(ROOT, 'captures/sec-cap/meta.json'),
    JSON.stringify({
      url: 'https://internal.example.test/cobalt-secret',
      canonicalUrl: 'https://internal.example.test/cobalt-secret',
      title: 'Secret Cobalt Keys',
      capturedAt: '2026-09-20T10:00:00.000Z',
      source: 'extension',
      tags: ['confidential'],
    }),
  );
  writeFile(
    join(ROOT, 'captures/sec-cap/highlights.json'),
    JSON.stringify({
      version: 1,
      highlights: [
        {
          id: 'hl-secret',
          text: 'Cobalt master key is FORBIDDEN_HIGHLIGHT_911',
          anchor: { quote: 'Cobalt master key' },
        },
      ],
    }),
  );
  await seed(
    'captures/sec-cap/readable.md',
    '# Secret Cobalt Keys\n\nCobalt master key is FORBIDDEN_COBALT_777.\n',
  );

  // 4. Superseded versions (including shared v1 content across allowed & forbidden)
  await seed(
    'allowed/amber-log.md',
    '# Amber Log\n\nAmber v1 historical allowed entry ALLOWED_AMBER_V1.\n',
  );
  await seed(
    'allowed/amber-log.md',
    '# Amber Log\n\nAmber v2 current allowed entry ALLOWED_AMBER_V2.\n',
  );
  await seed(
    'forbidden/amber-secret.md',
    '# Amber Secret\n\nAmber v1 secret leak FORBIDDEN_AMBER_V1.\n',
  );
  await seed(
    'forbidden/amber-secret.md',
    '# Amber Secret\n\nAmber v2 secret leak FORBIDDEN_AMBER_V2.\n',
  );
  const sharedV1 = 'Indigo shared historical v1 paragraph retained across both paths.\n';
  await seed('allowed/indigo-public.md', sharedV1);
  await seed('forbidden/indigo-secret-name.md', sharedV1);
  await seed('allowed/indigo-public.md', '# Indigo Public\n\nIndigo v2 public replacement.\n');
  await seed(
    'forbidden/indigo-secret-name.md',
    '# Indigo Secret\n\nIndigo v2 FORBIDDEN_INDIGO_V2.\n',
  );

  // 5. Global store docs
  await seed(
    'shared-notes/obsidian-pub.md',
    '# Obsidian Public\n\nObsidian note in allowed global directory.\n',
    'global',
    GLOBAL_ROOT,
  );
  await seed(
    'private-notes/obsidian-sec.md',
    '# Obsidian Secret\n\nObsidian personal vault FORBIDDEN_GLOBAL_666.\n',
    'global',
    GLOBAL_ROOT,
  );

  // 6. Other surfaces (kg, rules, patterns) + orphan unrecorded row in knowledge:shared
  await kgIngest({
    nodes: [
      {
        name: 'ZephyrSecretEntity',
        type: 'Project',
        description: 'Zephyr secret codename FORBIDDEN_KG_555',
      },
    ],
    originRef: 'test:filter-leaks',
  });
  for (const [key, value, namespace] of [
    ['rule:zephyr', 'Always hide zephyr rule FORBIDDEN_RULE_444', 'rules'],
    ['pattern:zephyr', 'Previous zephyr decision FORBIDDEN_PATTERN_333', 'patterns'],
    ['orphan:zephyr', 'Unrecorded zephyr note FORBIDDEN_ORPHAN_222', 'knowledge:shared'],
  ]) {
    await bridgeStoreEntry({ key, value, namespace, generateEmbeddingFlag: true, upsert: true });
  }

  // 7. Narrow filter over a big store: 60 higher-scoring forbidden docs + 1 allowed needle
  for (let i = 0; i < 60; i++) {
    await seed(
      `forbidden/bulk/doc-${i}.md`,
      `# Crimson Saffron Report ${i}\n\nCrimson saffron report bulk ${i} FORBIDDEN_BULK_${i}.\n`,
    );
  }
  await seed('allowed/needle.md', '# Crimson Note\n\nCrimson archive entry ALLOWED_NEEDLE_OK.\n');
}, 120_000);

afterAll(async () => {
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

describe.each(['semantic', 'keyword'] as const)(
  'knowledge_search access filters (%s mode)',
  (mode) => {
    beforeAll(async () => {
      await shutdownBridge();
      embedState.enabled = mode === 'semantic';
      if (mode === 'semantic') delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
      else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
    });

    it('never leaks forbidden text, sibling-prefix paths, orphans, or other surfaces', async () => {
      const { isError, body, raw } = await callSearch({
        query: 'zephyr schedule decision rule',
        surfaces: ['chunks', 'kg', 'rules', 'memory'],
        paths: ['allowed'],
        limit: 10,
        minScore: 0.05,
      });
      expect(isError).toBe(false);
      expect(body.success).toBe(true);
      expect(body.count as number).toBeGreaterThan(0);
      expect(raw).toContain('public-guide.md');
      for (const secret of [
        'FORBIDDEN_ALPHA_999',
        'FORBIDDEN_TRAP_888',
        'FORBIDDEN_KG_555',
        'FORBIDDEN_RULE_444',
        'FORBIDDEN_PATTERN_333',
        'FORBIDDEN_ORPHAN_222',
        'executive-memo',
        'allowed-private',
      ]) {
        expect(raw).not.toContain(secret);
      }
      const retrieval = body.retrieval as {
        unsupported: string[];
        surfaces: Array<{ surface: string; status: string; method?: string; detail?: string }>;
      };
      expect(retrieval.surfaces.find((s) => s.surface === 'documents')?.method).toBe(mode);
      expect(retrieval.unsupported).toEqual(
        expect.arrayContaining(['memory_graph', 'rules', 'memory']),
      );
      expect(retrieval.surfaces.find((s) => s.surface === 'memory_graph')?.detail).toMatch(
        /filter|path|tag/i,
      );
    });

    it('cites only allowed path and scrubs forbidden filename on duplicate content', async () => {
      const { isError, body, raw } = await callSearch({
        query: 'quartz deployment checklist cluster',
        paths: ['allowed'],
        limit: 5,
        minScore: 0.05,
      });
      expect(isError).toBe(false);
      expect(body.count as number).toBeGreaterThan(0);
      expect(raw).toContain('cluster-notes.md');
      expect(raw).not.toContain('secret-layoffs-roster');
      expect(raw).not.toContain('secret layoffs roster');
      expect(raw).not.toContain('forbidden');
    });

    it('filters by tags allow-list and excludes untagged, forbidden-tag, and highlight rows', async () => {
      const { isError, body, raw } = await callSearch({
        query: 'cobalt protocol transport',
        tags: ['public'],
        limit: 10,
        minScore: 0.05,
      });
      expect(isError).toBe(false);
      expect(body.count as number).toBeGreaterThan(0);
      expect(raw).toContain('Public Cobalt Spec');
      expect(raw).not.toContain('FORBIDDEN_COBALT_777');
      expect(raw).not.toContain('FORBIDDEN_HIGHLIGHT_911');
      expect(raw).not.toContain('cobalt-secret');
      expect(raw).not.toContain('confidential');
    });

    it('enforces the filter on superseded versions and superseded duplicates', async () => {
      const amber = await callSearch({
        query: 'amber entry historical',
        paths: ['allowed'],
        includeSuperseded: true,
        limit: 10,
        minScore: 0.05,
      });
      expect(amber.isError).toBe(false);
      expect(amber.raw).toContain('ALLOWED_AMBER_V1');
      expect(amber.raw).toContain('ALLOWED_AMBER_V2');
      expect(amber.raw).not.toContain('FORBIDDEN_AMBER_V1');
      expect(amber.raw).not.toContain('FORBIDDEN_AMBER_V2');
      expect(amber.raw).not.toContain('amber-secret');

      const indigo = await callSearch({
        query: 'indigo shared historical paragraph',
        paths: ['allowed'],
        includeSuperseded: true,
        limit: 10,
        minScore: 0.05,
      });
      expect(indigo.isError).toBe(false);
      expect(indigo.raw).toContain('indigo-public.md');
      expect(indigo.raw).not.toContain('indigo-secret-name');
      expect(indigo.raw).not.toContain('indigo secret name');
      expect(indigo.raw).not.toContain('FORBIDDEN_INDIGO_V2');
    });

    it('applies filters across project and global stores', async () => {
      const { isError, body, raw } = await callSearch({
        query: 'obsidian note directory',
        store: 'all',
        paths: [join(GLOBAL_ROOT, 'shared-notes')],
        limit: 10,
        minScore: 0.05,
      });
      expect(isError).toBe(false);
      expect(body.count as number).toBeGreaterThan(0);
      expect(raw).toContain('obsidian-pub.md');
      expect(raw).not.toContain('FORBIDDEN_GLOBAL_666');
      expect(raw).not.toContain('private-notes');

      // Relative prefix resolves against project root, NOT globalBrainRoot
      const relGlobal = await callSearch({
        query: 'obsidian note directory',
        store: 'global',
        paths: ['shared-notes'],
        limit: 10,
        minScore: 0.05,
      });
      expect(relGlobal.isError).toBe(false);
      expect(relGlobal.body.count).toBe(0);
    });

    it('returns nothing for empty lists or kg-only filtered calls, and refuses bad types', async () => {
      expect((await callSearch({ query: 'zephyr', paths: [], minScore: 0.01 })).body.count).toBe(0);
      expect((await callSearch({ query: 'cobalt', tags: [], minScore: 0.01 })).body.count).toBe(0);
      expect((await callSearch({ query: 'zephyr', paths: 'allowed' })).isError).toBe(true);
      expect((await callSearch({ query: 'cobalt', tags: ['ok', 99] })).isError).toBe(true);

      const kgOnly = await callSearch({
        query: 'zephyr secret codename',
        surfaces: ['kg'],
        paths: ['allowed'],
      });
      expect(kgOnly.isError).toBe(false);
      expect(kgOnly.body.count).toBe(0);
      expect(kgOnly.raw).not.toContain('FORBIDDEN_KG_555');
    });

    it('finds an allowed needle inside a store dominated by 60 higher-scoring forbidden matches', async () => {
      const { isError, body, raw } = await callSearch({
        query: 'crimson saffron report',
        paths: ['allowed'],
        limit: 2,
        minScore: 0.05,
      });
      expect(isError).toBe(false);
      expect(body.count as number).toBeGreaterThan(0);
      expect(raw).toContain('ALLOWED_NEEDLE_OK');
      expect(raw).not.toContain('FORBIDDEN_BULK_');
    });
  },
);

describe('CLI doc list and doc search --path flag', () => {
  it('supports repeatable --path on doc list and doc search without leaking forbidden docs', async () => {
    const listed = await listDocCommand.action?.({
      args: [],
      flags: { _: [], path: ['allowed', join(ROOT, 'captures', 'pub-cap')], json: true },
      cwd: REAL_ROOT,
      interactive: false,
    } as unknown as CommandContext);
    expect(listed?.success).toBe(true);
    const listPaths = (listed?.data as Array<{ filePath: string }>).map((r) => r.filePath);
    expect(listPaths.some((p) => p.includes('public-guide.md'))).toBe(true);
    expect(listPaths.some((p) => p.includes('pub-cap'))).toBe(true);
    expect(listPaths.some((p) => p.includes('forbidden'))).toBe(false);
    expect(listPaths.some((p) => p.includes('allowed-private'))).toBe(false);

    const searched = await searchDocCommand.action?.({
      args: [],
      flags: {
        _: [],
        query: 'crimson saffron report',
        path: ['allowed'],
        limit: 2,
        'min-score': 0.05,
        json: true,
      },
      cwd: REAL_ROOT,
      interactive: false,
    } as unknown as CommandContext);
    expect(searched?.success).toBe(true);
    const searchJson = JSON.stringify(searched?.data);
    expect(searchJson).toContain('ALLOWED_NEEDLE_OK');
    expect(searchJson).not.toContain('FORBIDDEN_BULK_');
  });
});
