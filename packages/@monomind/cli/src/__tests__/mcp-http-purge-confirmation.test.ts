/**
 * HTTP MCP transport confirmation check for `knowledge_remove` with `purge: true`.
 */

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/transformers-loader.js', async (original) => {
  const actual = await original<typeof import('../utils/transformers-loader.js')>();
  const { fakeTransformers } = await import('./retrieval-gate/fake-embedder.js');
  return { ...actual, loadTransformers: async () => fakeTransformers() };
});

import { ingestDocument, listDocuments } from '../knowledge/document-pipeline.js';
import { startHttpTransport } from '../mcp-http-server.js';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function rpcCall(
  url: string,
  method: string,
  params: Record<string, unknown>,
  id: number,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2026-07-28' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      },
    }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

describe('HTTP MCP transport knowledge_remove confirmation', () => {
  const ORIGINAL_CWD = process.cwd();
  const ORIGINAL_GLOBAL = process.env.MONOMIND_GLOBAL_BRAIN_DIR;
  const ORIGINAL_MM_CWD = process.env.MONOMIND_CWD;
  let root = '';
  let port = 0;
  let server: { close(): Promise<void> } | undefined;

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mm-http-purge-')));
    mkdirSync(join(root, '.monomind'), { recursive: true });
    process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(root, 'global-brain');
    delete process.env.MONOMIND_CWD;
    process.chdir(root);

    port = await getFreePort();
    server = await startHttpTransport(
      {
        transport: 'http',
        host: '127.0.0.1',
        port,
        pidFile: join(root, 'mcp.pid'),
        logFile: join(root, 'mcp.log'),
        daemonize: false,
        timeout: 30_000,
        tools: ['knowledge_remove'],
        toolsets: undefined as unknown as string[],
        readOnly: false,
      },
      () => {},
    );
  }, 60_000);

  afterAll(async () => {
    try {
      await server?.close();
    } catch {
      /* best effort */
    }
    process.chdir(ORIGINAL_CWD);
    if (ORIGINAL_GLOBAL === undefined) delete process.env.MONOMIND_GLOBAL_BRAIN_DIR;
    else process.env.MONOMIND_GLOBAL_BRAIN_DIR = ORIGINAL_GLOBAL;
    if (ORIGINAL_MM_CWD !== undefined) process.env.MONOMIND_CWD = ORIGINAL_MM_CWD;
  });

  it('requires confirmation and keeps the document indexed on purge: true', async () => {
    const docPath = join(root, 'keep-me.md');
    writeFileSync(docPath, '# Calibration Notes\n\nKeep pressure gauge zeroed before testing.\n');
    const ing = await ingestDocument(docPath, 'shared', root);
    expect(ing.error).toBeUndefined();
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).toContain(docPath);

    const url = `http://127.0.0.1:${port}/rpc`;
    const call = await rpcCall(
      url,
      'tools/call',
      { name: 'knowledge_remove', arguments: { path: docPath, purge: true } },
      2,
    );
    expect(call.status).toBe(200);
    expect(call.body.error).toBeUndefined();

    const result = call.body.result as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
    };
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(String(result.content?.[0]?.text ?? '{}')) as {
      success?: boolean;
      requiresConfirmation?: boolean;
      fallback?: string;
    };
    expect(parsed.success).toBe(false);
    expect(parsed.requiresConfirmation).toBe(true);
    expect(parsed.fallback).toContain('--purge');
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).toContain(docPath);
  });

  it('still allows non-purge knowledge_remove over HTTP', async () => {
    const docPath = join(root, 'forget-me.md');
    writeFileSync(docPath, '# Temporary Note\n\nRemove without purge.\n');
    const ing = await ingestDocument(docPath, 'shared', root);
    expect(ing.error).toBeUndefined();
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).toContain(docPath);

    const url = `http://127.0.0.1:${port}/rpc`;
    const call = await rpcCall(
      url,
      'tools/call',
      { name: 'knowledge_remove', arguments: { path: docPath } },
      3,
    );
    expect(call.status).toBe(200);
    expect(call.body.error).toBeUndefined();
    const result = call.body.result as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
    };
    expect(result.isError).not.toBe(true);
    const parsed = JSON.parse(String(result.content?.[0]?.text ?? '{}')) as { success?: boolean };
    expect(parsed.success).toBe(true);
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).not.toContain(docPath);
  });
});
