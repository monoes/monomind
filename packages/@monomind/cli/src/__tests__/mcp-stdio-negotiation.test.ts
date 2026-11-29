/**
 * The stdio `initialize` answered `protocolVersion: "2024-11-05"` whatever the
 * client asked for, while the HTTP/WS server (@monoes/mcp) negotiates up to
 * 2025-11-25. It now answers the requested version when supported, else the
 * newest. Also: the handler's default serverInfo.version was a stale '3.0.0',
 * and `mcp start --tools` must restrict what the stdio server exposes.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const TOOLS = ['pick', 'memory_store', 'monograph_query'].map((name) => ({
  name,
  description: name,
  inputSchema: { type: 'object' },
  enabled: true,
}));

vi.mock('../mcp-client.js', () => ({
  listMCPTools: async () => TOOLS.filter((t) => t.name !== 'memory_store'),
  getToolMetadata: async (name: string) => TOOLS.find((t) => t.name === name),
  hasTool: async (name: string) => TOOLS.some((t) => t.name === name),
  isToolDisabled: () => false,
  callMCPTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
}));

import { handleMCPMessage } from '../mcp-stdio-handler.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../mcp-tools/mcp-modern.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkgVersion = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')).version;

async function initialize(protocolVersion?: string) {
  const res = await handleMCPMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { ...(protocolVersion ? { protocolVersion } : {}), clientInfo: { name: 't' } },
    },
    's',
    { onInitialize: () => {} },
  );
  return res?.result as { protocolVersion: string; serverInfo: { version: string } };
}

describe('stdio initialize', () => {
  it('answers the version the client asked for when supported', async () => {
    expect((await initialize('2025-11-25')).protocolVersion).toBe('2025-11-25');
    expect((await initialize('2025-06-18')).protocolVersion).toBe('2025-06-18');
    expect((await initialize('2024-11-05')).protocolVersion).toBe('2024-11-05');
  });

  it('answers the newest supported version otherwise', async () => {
    expect((await initialize('1999-01-01')).protocolVersion).toBe('2025-11-25');
    expect((await initialize()).protocolVersion).toBe('2025-11-25');
  });

  it('supports the same versions as the HTTP/WS server', () => {
    const src = readFileSync(join(PKG, '..', 'mcp', 'src', 'server-core.ts'), 'utf8');
    const m = /SUPPORTED_PROTOCOL_VERSIONS = (\[[^\]]*\])/.exec(src);
    expect(m).not.toBeNull();
    expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual(JSON.parse(m![1].replace(/'/g, '"')));
  });

  it('reports the package.json version by default, not 3.0.0', async () => {
    expect((await initialize('2025-11-25')).serverInfo.version).toBe(pkgVersion);
  });

  it('the in-process stdio loop does not hardcode a version either', () => {
    const src = readFileSync(join(PKG, 'src', 'mcp-stdio-server.ts'), 'utf8');
    expect(src).not.toMatch(/VERSION = '3\.0\.0'/);
  });
});

describe('stdio --tools allowlist', () => {
  const opts = { tools: ['pick', 'memory_store'], onInitialize: () => {} };

  it('tools/list shows only the allowed tools, including non-core ones', async () => {
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, 's', opts);
    const names = (res?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toEqual(['pick', 'memory_store']);
  });

  it('tools/call refuses a tool outside the allowlist', async () => {
    const res = await handleMCPMessage(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'monograph_query' } },
      's',
      opts,
    );
    expect(res?.error?.code).toBe(-32601);
  });

  it('with no allowlist every advertised tool is listed', async () => {
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, 's', {
      onInitialize: () => {},
    });
    const names = (res?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toEqual(['pick', 'monograph_query']);
  });
});
