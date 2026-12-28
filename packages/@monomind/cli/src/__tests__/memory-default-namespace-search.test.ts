import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MCPToolResult } from '../mcp-tools/types.js';
import { routeQuery, surfacesFor } from '../memory/query-router.js';
import { handleOrgKnowledgeRoutes } from '../ui/routes-org-knowledge.mjs';

describe('plain memory store notes are found by knowledge_search and dashboard search', () => {
  const originalCwd = process.cwd();
  const originalMmCwd = process.env.MONOMIND_CWD;
  const originalBrain = process.env.MONOMIND_GLOBAL_BRAIN_DIR;
  let root = '';
  let brain = '';

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'mm-default-ns-')));
    brain = join(root, 'global-brain');
    fs.mkdirSync(join(root, '.monomind'), { recursive: true });
    fs.mkdirSync(brain, { recursive: true });
    process.env.MONOMIND_CWD = root;
    process.env.MONOMIND_GLOBAL_BRAIN_DIR = brain;
    process.chdir(root);

    // Store one note in the default namespace (as plain `memory store` does)
    // and one note in the patterns namespace.
    const { bridgeStoreEntry } = await import('../memory/memory-bridge.js');
    const savedDefault = await bridgeStoreEntry({
      key: 'staging-port-note',
      value: 'Zephyr staging proxy listens on port 8443 with mTLS enabled',
      namespace: 'default',
    });
    expect(savedDefault?.success).toBe(true);

    const savedPattern = await bridgeStoreEntry({
      key: 'pattern-retry-backoff',
      value: 'Quasar webhook delivery uses exponential backoff starting at 250ms',
      namespace: 'patterns',
    });
    expect(savedPattern?.success).toBe(true);
  });

  afterAll(async () => {
    const { shutdownBridge } = await import('../memory/memory-bridge.js');
    await shutdownBridge();
    process.chdir(originalCwd);
    if (originalMmCwd === undefined) delete process.env.MONOMIND_CWD;
    else process.env.MONOMIND_CWD = originalMmCwd;
    if (originalBrain === undefined) delete process.env.MONOMIND_GLOBAL_BRAIN_DIR;
    else process.env.MONOMIND_GLOBAL_BRAIN_DIR = originalBrain;
  });

  it('routes plain non-code queries to include memory while keeping code and rule-matched queries focused', () => {
    const plain = routeQuery('Zephyr staging proxy port 8443');
    expect(plain.confident).toBe(true);
    expect(plain.codeQuery).toBe(false);
    expect(surfacesFor(plain)).toEqual(['chunks', 'memory']);

    const code = routeQuery('what calls the scheduler');
    expect(code.codeQuery).toBe(true);
    expect(surfacesFor(code)).toEqual(['chunks']);

    expect(surfacesFor(routeQuery('what is the readme'))).toEqual(['chunks']);
    expect(surfacesFor(routeQuery('how does ingest depend on chunking'))).toEqual(['chunks', 'kg']);
    expect(surfacesFor(routeQuery('coding conventions'))).toEqual(['chunks', 'rules']);
  });

  it('MCP knowledge_search finds a default-namespace note without explicit surfaces', async () => {
    const { knowledgeTools } = await import('../mcp-tools/knowledge-tools.js');
    const search = knowledgeTools.find((t) => t.name === 'knowledge_search')!;
    const res = (await search.handler(
      { query: 'Zephyr staging proxy port 8443' },
      {} as never,
    )) as MCPToolResult;
    const payload = JSON.parse(String(res.content[0].text)) as {
      success: boolean;
      routing: { surfaces: string[] };
      results: Array<{ kind: string; key?: string; text?: string }>;
    };

    expect(payload.success).toBe(true);
    expect(payload.routing.surfaces).toContain('memory');
    expect(
      payload.results.some(
        (r) => r.kind === 'memory' && r.key === 'staging-port-note' && r.text?.includes('8443'),
      ),
    ).toBe(true);
  });

  it('MCP knowledge_search still finds patterns-namespace entries', async () => {
    const { knowledgeTools } = await import('../mcp-tools/knowledge-tools.js');
    const search = knowledgeTools.find((t) => t.name === 'knowledge_search')!;
    const res = (await search.handler(
      { query: 'Quasar webhook exponential backoff' },
      {} as never,
    )) as MCPToolResult;
    const payload = JSON.parse(String(res.content[0].text)) as {
      results: Array<{ kind: string; key?: string; text?: string }>;
    };

    expect(
      payload.results.some((r) => r.kind === 'memory' && r.key === 'pattern-retry-backoff'),
    ).toBe(true);
  });

  it('dashboard POST /api/knowledge/search returns a default-namespace note on a plain query', async () => {
    const bridge = await import('../memory/memory-bridge.js');
    const req = Object.assign(new EventEmitter(), { method: 'POST' });
    let answer!: (body: string) => void;
    const body = new Promise<string>((resolve) => {
      answer = resolve;
    });
    const res = { writeHead: () => {}, end: (text: string) => answer(text) };

    await handleOrgKnowledgeRoutes(req, res, '/api/knowledge/search', null, {
      _getKnowledgeBridge: async () => bridge,
    });
    req.emit(
      'data',
      JSON.stringify({ query: 'Zephyr staging proxy port 8443', scope: 'project', limit: 5 }),
    );
    req.emit('end');

    const payload = JSON.parse(await body) as {
      results: Array<{ key?: string; content?: string; memory?: boolean }>;
    };
    expect(
      payload.results.some(
        (r) => r.memory === true && r.key === 'staging-port-note' && r.content?.includes('8443'),
      ),
    ).toBe(true);
  });

  it('doc search finds a default-namespace note after any matching documents', async () => {
    const { ingestDocument } = await import('../knowledge/document-pipeline.js');
    const { searchDocCommand } = await import('../commands/doc-search.js');

    const docFile = join(root, 'zephyr-guide.md');
    fs.writeFileSync(
      docFile,
      'Zephyr staging proxy deployment guide covering port 8443 configuration.\n',
    );
    const ing = await ingestDocument(docFile, 'shared', root);
    expect(ing.error).toBeUndefined();

    const res = await searchDocCommand.action!({
      args: [],
      flags: { query: 'Zephyr staging proxy port 8443', store: 'project', limit: 5, json: true },
      cwd: root,
    } as never);
    expect(res?.success).toBe(true);
    const results = (res?.data ?? []) as Array<{ kind: string; key?: string; text?: string }>;
    const docIdx = results.findIndex((r) => r.kind === 'excerpt');
    const noteIdx = results.findIndex((r) => r.kind === 'memory' && r.key === 'staging-port-note');
    expect(docIdx).toBeGreaterThanOrEqual(0);
    expect(noteIdx).toBeGreaterThan(docIdx);
  });
});
