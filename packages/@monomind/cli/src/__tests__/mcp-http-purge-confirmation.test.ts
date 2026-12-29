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
import { createHttpPurgeConfirmationGate, hashPurgeBinding } from '../mcp-http-purge.js';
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

  it('requires a one-time confirmation code on first purge and deletes on second identical call', async () => {
    const docPath = join(root, 'keep-me.md');
    writeFileSync(docPath, '# Calibration Notes\n\nKeep pressure gauge zeroed before testing.\n');
    const ing = await ingestDocument(docPath, 'shared', root);
    expect(ing.error).toBeUndefined();
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).toContain(docPath);

    const url = `http://127.0.0.1:${port}/rpc`;
    const first = await rpcCall(
      url,
      'tools/call',
      { name: 'knowledge_remove', arguments: { path: docPath, purge: true } },
      2,
    );
    expect(first.status).toBe(200);
    expect(first.body.error).toBeUndefined();

    const firstRes = first.body.result as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
    };
    expect(firstRes.isError).toBe(true);
    const firstParsed = JSON.parse(String(firstRes.content?.[0]?.text ?? '{}')) as {
      success?: boolean;
      requiresConfirmation?: boolean;
      confirm?: string;
      message?: string;
    };
    expect(firstParsed.success).toBe(false);
    expect(firstParsed.requiresConfirmation).toBe(true);
    expect(typeof firstParsed.confirm).toBe('string');
    expect(firstParsed.confirm!.length).toBeGreaterThanOrEqual(16);
    expect(firstParsed.message).toContain(firstParsed.confirm!);
    expect(firstParsed.message).toMatch(/confirm/i);
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).toContain(docPath);

    // Second identical call carrying the one-time code deletes the document
    const second = await rpcCall(
      url,
      'tools/call',
      {
        name: 'knowledge_remove',
        arguments: { path: docPath, purge: true, confirm: firstParsed.confirm },
      },
      3,
    );
    expect(second.status).toBe(200);
    expect(second.body.error).toBeUndefined();
    const secondRes = second.body.result as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
    };
    expect(secondRes.isError).not.toBe(true);
    const secondParsed = JSON.parse(String(secondRes.content?.[0]?.text ?? '{}')) as {
      success?: boolean;
      purged?: boolean;
    };
    expect(secondParsed.success).toBe(true);
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).not.toContain(docPath);

    // Reusing the consumed code after re-ingesting deletes nothing and returns a fresh code
    const reing = await ingestDocument(docPath, 'shared', root);
    expect(reing.error).toBeUndefined();
    const reused = await rpcCall(
      url,
      'tools/call',
      {
        name: 'knowledge_remove',
        arguments: { path: docPath, purge: true, confirm: firstParsed.confirm },
      },
      4,
    );
    const reusedRes = reused.body.result as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
    };
    expect(reusedRes.isError).toBe(true);
    const reusedParsed = JSON.parse(String(reusedRes.content?.[0]?.text ?? '{}')) as {
      success?: boolean;
      requiresConfirmation?: boolean;
      confirm?: string;
    };
    expect(reusedParsed.success).toBe(false);
    expect(reusedParsed.requiresConfirmation).toBe(true);
    expect(reusedParsed.confirm).toBeTruthy();
    expect(reusedParsed.confirm).not.toBe(firstParsed.confirm);
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).toContain(docPath);
  });

  it('rejects wrong, expired, and foreign (document, scope, project) confirmation codes and returns a new code', async () => {
    const docA = join(root, 'doc-a.md');
    const docB = join(root, 'doc-b.md');
    writeFileSync(docA, '# Doc A\n\nValve pressure spec A.\n');
    writeFileSync(docB, '# Doc B\n\nValve pressure spec B.\n');
    expect((await ingestDocument(docA, 'shared', root)).error).toBeUndefined();
    expect((await ingestDocument(docB, 'shared', root)).error).toBeUndefined();
    expect((await ingestDocument(docA, 'alt', root)).error).toBeUndefined();

    const url = `http://127.0.0.1:${port}/rpc`;
    const ask = async (args: Record<string, unknown>, id: number) => {
      const call = await rpcCall(
        url,
        'tools/call',
        { name: 'knowledge_remove', arguments: args },
        id,
      );
      const res = call.body.result as {
        isError?: boolean;
        content?: Array<{ type: string; text: string }>;
      };
      return {
        isError: res.isError,
        parsed: JSON.parse(String(res.content?.[0]?.text ?? '{}')) as {
          success?: boolean;
          requiresConfirmation?: boolean;
          confirm?: string;
        },
      };
    };

    // Wrong code
    const wrong = await ask({ path: docA, purge: true, confirm: 'wrong-code-0000' }, 10);
    expect(wrong.isError).toBe(true);
    expect(wrong.parsed.requiresConfirmation).toBe(true);
    expect(wrong.parsed.confirm).toBeTruthy();
    expect(wrong.parsed.confirm).not.toBe('wrong-code-0000');
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).toContain(docA);

    const codeForA = wrong.parsed.confirm!;

    // Foreign document: docA's code used on docB
    const foreignDoc = await ask({ path: docB, purge: true, confirm: codeForA }, 11);
    expect(foreignDoc.isError).toBe(true);
    expect(foreignDoc.parsed.requiresConfirmation).toBe(true);
    expect(foreignDoc.parsed.confirm).toBeTruthy();
    expect(foreignDoc.parsed.confirm).not.toBe(codeForA);
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).toContain(docB);

    // Foreign scope: docA's shared code used on docA in alt scope
    const foreignScope = await ask(
      { path: docA, scope: 'alt', purge: true, confirm: codeForA },
      12,
    );
    expect(foreignScope.isError).toBe(true);
    expect(foreignScope.parsed.requiresConfirmation).toBe(true);
    expect(foreignScope.parsed.confirm).toBeTruthy();
    expect(foreignScope.parsed.confirm).not.toBe(codeForA);
    expect(listDocuments(root, 'alt').map((d) => d.filePath)).toContain(docA);

    // Foreign project: code issued for relative path in root used after switching project root
    const relIssue = await ask({ path: 'doc-a.md', purge: true }, 13);
    const relCode = relIssue.parsed.confirm!;
    const otherRoot = realpathSync(mkdtempSync(join(tmpdir(), 'mm-http-purge-other-')));
    mkdirSync(join(otherRoot, '.monomind'), { recursive: true });
    const otherDoc = join(otherRoot, 'doc-a.md');
    writeFileSync(otherDoc, '# Other project Doc A\n\nSeparate project content.\n');
    expect((await ingestDocument(otherDoc, 'shared', otherRoot)).error).toBeUndefined();
    process.chdir(otherRoot);
    try {
      const foreignProject = await ask({ path: 'doc-a.md', purge: true, confirm: relCode }, 14);
      expect(foreignProject.isError).toBe(true);
      expect(foreignProject.parsed.requiresConfirmation).toBe(true);
      expect(foreignProject.parsed.confirm).toBeTruthy();
      expect(foreignProject.parsed.confirm).not.toBe(relCode);
      expect(listDocuments(otherRoot, 'shared').map((d) => d.filePath)).toContain(otherDoc);
    } finally {
      process.chdir(root);
    }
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
      20,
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

  it('refuses paths longer than 4096 characters without issuing or evicting pending codes', async () => {
    const gate = createHttpPurgeConfirmationGate();
    const okFirst = gate.check({ path: 'a'.repeat(4096), purge: true });
    expect(okFirst).not.toBeNull();
    const okParsed = JSON.parse(okFirst!.content[0].text) as {
      requiresConfirmation?: boolean;
      confirm?: string;
    };
    expect(okParsed.requiresConfirmation).toBe(true);
    expect(okParsed.confirm).toBeTruthy();

    const tooLongPath = 'a'.repeat(4097);
    const refused = gate.check({ path: tooLongPath, purge: true });
    expect(refused).not.toBeNull();
    expect(refused!.isError).toBe(true);
    const refusedParsed = JSON.parse(refused!.content[0].text) as {
      success?: boolean;
      requiresConfirmation?: boolean;
      confirm?: string;
      error?: string;
    };
    expect(refusedParsed.success).toBe(false);
    expect(refusedParsed.requiresConfirmation).toBeUndefined();
    expect(refusedParsed.confirm).toBeUndefined();
    expect(refusedParsed.error).toMatch(/4096/);

    // Also refused over HTTP RPC
    const url = `http://127.0.0.1:${port}/rpc`;
    const rpcRefused = await rpcCall(
      url,
      'tools/call',
      { name: 'knowledge_remove', arguments: { path: tooLongPath, purge: true } },
      30,
    );
    expect(rpcRefused.status).toBe(200);
    expect(rpcRefused.body.error).toBeUndefined();
    const rpcRes = rpcRefused.body.result as {
      isError?: boolean;
      content?: Array<{ text: string }>;
    };
    expect(rpcRes.isError).toBe(true);
    const rpcParsed = JSON.parse(String(rpcRes.content?.[0]?.text ?? '{}')) as {
      success?: boolean;
      requiresConfirmation?: boolean;
      confirm?: string;
    };
    expect(rpcParsed.success).toBe(false);
    expect(rpcParsed.requiresConfirmation).toBeUndefined();
    expect(rpcParsed.confirm).toBeUndefined();

    // Original 4096-char pending code still works after oversized requests
    expect(
      gate.check({ path: 'a'.repeat(4096), purge: true, confirm: okParsed.confirm }),
    ).toBeNull();
  });

  it('keeps at most 256 pending codes and separates bound tuple fields', () => {
    const gate = createHttpPurgeConfirmationGate({ maxEntries: 500 });
    const codes: string[] = [];
    for (let i = 0; i < 260; i++) {
      const res = gate.check({ path: `doc-${i}.md`, purge: true });
      const parsed = JSON.parse(res!.content[0].text) as { confirm: string };
      codes.push(parsed.confirm);
    }

    // Oldest 4 codes were evicted (cap is 256)
    const evicted = gate.check({ path: 'doc-0.md', purge: true, confirm: codes[0] });
    expect(evicted).not.toBeNull();
    const evicted3 = gate.check({ path: 'doc-3.md', purge: true, confirm: codes[3] });
    expect(evicted3).not.toBeNull();

    // Newer entries remain valid
    expect(gate.check({ path: 'doc-259.md', purge: true, confirm: codes[259] })).toBeNull();

    // Delimiter-like tuple values produce distinct fixed-size hashes and cannot cross-match
    const h1 = hashPurgeBinding('a|b', 'c', '/proj');
    const h2 = hashPurgeBinding('a', 'b|c', '/proj');
    expect(h1.length).toBe(32);
    expect(h2.length).toBe(32);
    expect(h1.equals(h2)).toBe(false);
    expect(hashPurgeBinding('x'.repeat(4096), 's'.repeat(10_000), '/proj').length).toBe(32);

    const tupleGate = createHttpPurgeConfirmationGate();
    const first = JSON.parse(
      tupleGate.check({ path: 'a|b', scope: 'c', purge: true })!.content[0].text,
    ) as { confirm: string };
    expect(
      tupleGate.check({ path: 'a', scope: 'b|c', purge: true, confirm: first.confirm }),
    ).not.toBeNull();
    expect(
      tupleGate.check({ path: 'a|b', scope: 'c', purge: true, confirm: first.confirm }),
    ).toBeNull();
  });

  it('expires confirmation codes after five minutes over HTTP and returns a new one', async () => {
    const docPath = join(root, 'expire-me.md');
    writeFileSync(docPath, '# Expiring Note\n\nCode expires after five minutes.\n');
    expect((await ingestDocument(docPath, 'shared', root)).error).toBeUndefined();

    const url = `http://127.0.0.1:${port}/rpc`;
    const start = Date.now();
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(start);
      const issued = await rpcCall(
        url,
        'tools/call',
        { name: 'knowledge_remove', arguments: { path: docPath, purge: true } },
        21,
      );
      const issuedParsed = JSON.parse(
        String(
          (issued.body.result as { content?: Array<{ text: string }> }).content?.[0]?.text ?? '{}',
        ),
      ) as { confirm?: string };
      expect(issuedParsed.confirm).toBeTruthy();

      nowSpy.mockReturnValue(start + 5 * 60 * 1000 + 1);
      const expired = await rpcCall(
        url,
        'tools/call',
        {
          name: 'knowledge_remove',
          arguments: { path: docPath, purge: true, confirm: issuedParsed.confirm },
        },
        22,
      );
      const expiredRes = expired.body.result as {
        isError?: boolean;
        content?: Array<{ text: string }>;
      };
      expect(expiredRes.isError).toBe(true);
      const expiredParsed = JSON.parse(String(expiredRes.content?.[0]?.text ?? '{}')) as {
        success?: boolean;
        requiresConfirmation?: boolean;
        confirm?: string;
      };
      expect(expiredParsed.success).toBe(false);
      expect(expiredParsed.requiresConfirmation).toBe(true);
      expect(expiredParsed.confirm).toBeTruthy();
      expect(expiredParsed.confirm).not.toBe(issuedParsed.confirm);
      expect(listDocuments(root, 'shared').map((d) => d.filePath)).toContain(docPath);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
