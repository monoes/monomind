/**
 * MCP 2026-07-28 additions on the three stdio entry points (see
 * mcp-resources-entry-points.test.ts for why wiring is asserted at source
 * level: bin/ loops import compiled dist/). Behaviour is covered against the
 * shared helper and the resource router directly.
 */

import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { handleMCPMessage } from '../mcp-stdio-handler.js';
import {
  buildDiscoverResult,
  checkRequestedVersion,
  UNSUPPORTED_PROTOCOL_VERSION,
  withCacheHints,
} from '../mcp-tools/mcp-modern.js';
import { handleResourceMethod } from '../mcp-tools/resource-router.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// bin/cli.js and bin/mcp-server.js delegate to this handler (asserted in
// mcp-resources-entry-points.test.ts), so it is the one source to check.
const ENTRY_POINTS = ['src/mcp-stdio-handler.ts'];
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';

describe('mcp-modern helper', () => {
  it('discover result matches the spec shape', () => {
    const r = buildDiscoverResult({ name: 'monomind', version: '1' }, { tools: {} });
    expect(r.resultType).toBe('complete');
    expect(r.supportedVersions).toEqual(['2026-07-28']);
    expect(r._meta['io.modelcontextprotocol/serverInfo']).toEqual({
      name: 'monomind',
      version: '1',
    });
    expect(r.ttlMs).toBeGreaterThanOrEqual(0);
    expect(r.cacheScope).toBe('public');
  });

  it('withCacheHints keeps the result and adds ttlMs/cacheScope', () => {
    expect(withCacheHints({ tools: [] }, 'private')).toMatchObject({
      tools: [],
      cacheScope: 'private',
      ttlMs: expect.any(Number),
    });
  });

  it('legacy params (no declared version) are never rejected', () => {
    expect(checkRequestedVersion(undefined)).toBeNull();
    expect(checkRequestedVersion({})).toBeNull();
    expect(checkRequestedVersion({ _meta: { progressToken: 1 } })).toBeNull();
    expect(checkRequestedVersion({ protocolVersion: '2024-11-05', capabilities: {} })).toBeNull();
  });

  it('accepts 2026-07-28 and rejects any other declared version', () => {
    expect(checkRequestedVersion({ _meta: { [VERSION_KEY]: '2026-07-28' } })).toBeNull();
    expect(checkRequestedVersion({ _meta: { [VERSION_KEY]: '1900-01-01' } })).toEqual({
      code: UNSUPPORTED_PROTOCOL_VERSION,
      message: 'Unsupported protocol version',
      data: { supported: ['2026-07-28'], requested: '1900-01-01' },
    });
  });
});

describe('resource router cache hints', () => {
  it('resources/list and templates/list are public, with ttlMs', async () => {
    for (const method of ['resources/list', 'resources/templates/list']) {
      const res = await handleResourceMethod(method, {});
      expect(res && 'result' in res && (res.result as any).cacheScope).toBe('public');
      expect(res && 'result' in res && (res.result as any).ttlMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('errors carry no cache hints', async () => {
    const res = await handleResourceMethod('resources/read', { uri: '' });
    expect(res).toEqual({
      error: { code: -32602, message: 'Invalid params.uri: expected a string' },
    });
  });
});

describe('stdio entry points', () => {
  it.each(ENTRY_POINTS)('%s serves server/discover, version check and cache hints', (file) => {
    const source = fs.readFileSync(join(PKG, file), 'utf-8');
    expect(source).toContain("case 'server/discover':");
    expect(source).toContain('buildDiscoverResult');
    expect(source).toContain('checkRequestedVersion');
    expect(source).toContain('withCacheHints');
  });

  it.each(ENTRY_POINTS)('%s keeps the legacy initialize handshake', (file) => {
    const source = fs.readFileSync(join(PKG, file), 'utf-8');
    expect(source).toContain("case 'initialize':");
    // Negotiated: a 2024-11-05 client still gets 2024-11-05 back
    // (mcp-stdio-negotiation.test.ts).
    expect(source).toContain('protocolVersion: negotiateProtocolVersion(params.protocolVersion)');
    expect(source).toContain("case 'notifications/initialized':");
  });
});

describe('modern resultType contract and production error shapes', () => {
  const modernMeta = { [VERSION_KEY]: '2026-07-28' };

  it('adds resultType: complete to every modern reply while keeping legacy replies unchanged', async () => {
    const methods: Array<{
      name: string;
      method: string;
      params?: Record<string, unknown>;
      legacyHasResultType?: boolean;
    }> = [
      { name: 'server/discover', method: 'server/discover', legacyHasResultType: true },
      { name: 'initialize', method: 'initialize', params: {} },
      { name: 'tools/list', method: 'tools/list', legacyHasResultType: true },
      {
        name: 'tools/call (success)',
        method: 'tools/call',
        params: { name: 'agent_list', arguments: {} },
      },
      {
        name: 'tools/call (validation error)',
        method: 'tools/call',
        params: { name: 'agent_spawn', arguments: {} },
      },
      { name: 'resources/list', method: 'resources/list', params: {} },
      { name: 'resources/templates/list', method: 'resources/templates/list', params: {} },
      {
        name: 'resources/read',
        method: 'resources/read',
        params: { uri: 'capture://global' },
      },
      { name: 'ping', method: 'ping', params: {} },
    ];

    for (const tc of methods) {
      const modernRes = await handleMCPMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: tc.method,
          params: { ...(tc.params ?? {}), _meta: modernMeta },
        },
        'modern-contract',
        { onInitialize: () => {} },
      );
      expect(modernRes?.error, `${tc.name} modern error`).toBeUndefined();
      expect((modernRes?.result as Record<string, unknown>)?.resultType, `${tc.name} modern`).toBe(
        'complete',
      );

      const legacyRes = await handleMCPMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: tc.method,
          ...(tc.params ? { params: tc.params } : {}),
        },
        'legacy-contract',
        { onInitialize: () => {} },
      );
      expect(legacyRes?.error, `${tc.name} legacy error`).toBeUndefined();
      if (!tc.legacyHasResultType) {
        expect(
          (legacyRes?.result as Record<string, unknown>)?.resultType,
          `${tc.name} legacy`,
        ).toBeUndefined();
      }
    }
  });

  it('lets validation error messages survive NODE_ENV=production while hiding internal errors and keeping -32601 for unknown tools', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const missingParam = await handleMCPMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'agent_spawn', arguments: {} },
        },
        'prod-err',
      );
      expect(missingParam?.error).toBeUndefined();
      const missingText = (missingParam?.result as { content: Array<{ text: string }> }).content[0]
        .text;
      expect(missingText).toContain('missing required parameter: agentType');

      const unknown = await handleMCPMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'definitely_nonexistent_tool_xyz', arguments: {} },
        },
        'prod-err',
      );
      expect(unknown?.error?.code).toBe(-32601);

      const { TOOL_REGISTRY } = await import('../mcp-client-registry.js');
      const secretToolName = 'pick_prod_internal_throw_test';
      TOOL_REGISTRY.set(secretToolName, {
        name: secretToolName,
        description: 'test tool that throws an internal error',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => {
          throw new Error('EACCES /private/internal/secret/path');
        },
      });
      try {
        const internal = await handleMCPMessage(
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: secretToolName, arguments: {} },
          },
          'prod-err',
        );
        const internalText = (internal?.result as { content: Array<{ text: string }> }).content[0]
          .text;
        expect(internalText).toBe('Tool execution failed');
      } finally {
        TOOL_REGISTRY.delete(secretToolName);
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });
});
