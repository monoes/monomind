/**
 * #790: a tool that fails by returning `{ isError: true }` (not by throwing)
 * must reach the client flagged as an error and be counted as a failure.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const callMCPTool = vi.fn();

vi.mock('../mcp-tools/monograph/build-process.js', () => ({
  buildInChild: vi.fn().mockRejectedValue(new Error('boom')),
}));

vi.mock('../mcp-client.js', () => ({
  listMCPTools: vi.fn().mockReturnValue([]),
  hasTool: vi.fn().mockResolvedValue(true),
  callMCPTool: (...args: unknown[]) => callMCPTool(...args),
}));

import { handleMCPMessage } from '../mcp-stdio-handler.js';
import { monographBuildTool } from '../mcp-tools/monograph/build-tools.js';
import { getRequestCounts, resetRequestCounts } from '../mcp-tools/request-tracker.js';

describe('monograph_build failure', () => {
  it('returns isError with the explained message', async () => {
    const result = (await monographBuildTool.handler({ path: '/nonexistent-repo' }, undefined)) as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Monograph build failed for /nonexistent-repo');
    expect(result.content[0].text).toContain('boom');
  });
});

describe('stdio handler request tracking', () => {
  beforeEach(() => {
    resetRequestCounts();
    callMCPTool.mockReset();
  });

  const call = () =>
    handleMCPMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'some_tool', arguments: {} } },
      'session-1',
    );

  it('counts an isError result as a failure and passes it through', async () => {
    const failed = { content: [{ type: 'text', text: 'nope' }], isError: true };
    callMCPTool.mockResolvedValue(failed);
    const res = await call();
    expect(res?.result).toEqual(failed);
    expect(getRequestCounts()).toMatchObject({ total: 1, success: 0, errors: 1 });
  });

  it('counts a normal result as a success', async () => {
    callMCPTool.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    await call();
    expect(getRequestCounts()).toMatchObject({ total: 1, success: 1, errors: 0 });
  });

  it('flags a failed plain result as isError', async () => {
    callMCPTool.mockResolvedValue({ success: false, error: 'Agent not found' });
    const res = await call();
    expect(res?.result).toMatchObject({ isError: true });
    expect(getRequestCounts()).toMatchObject({ total: 1, success: 0, errors: 1 });
  });

  it('returns a thrown tool error as an isError result, not a JSON-RPC error', async () => {
    callMCPTool.mockRejectedValue(
      new Error("MCP tool 'some_tool' missing required parameter: task"),
    );
    const res = await call();
    expect(res?.error).toBeUndefined();
    expect(res?.result).toEqual({
      content: [{ type: 'text', text: "MCP tool 'some_tool' missing required parameter: task" }],
      isError: true,
    });
    expect(getRequestCounts()).toMatchObject({ total: 1, errors: 1 });
  });
});

describe('stdio handler protocol edges', () => {
  it.each([
    ['null', null],
    ['an array', []],
    ['a number', 3],
  ])('answers %s with -32600 and id null', async (_label, message) => {
    const res = await handleMCPMessage(message, 's');
    expect(res).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
  });

  it.each([
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
    { jsonrpc: '2.0', method: 'notifications/roots/list_changed' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 7, result: {} },
    { jsonrpc: '2.0', id: 7, error: { code: 1, message: 'x' } },
    { jsonrpc: '2.0' },
  ])('does not reply to %j', async (message) => {
    expect(await handleMCPMessage(message, 's')).toBeNull();
  });

  it('still rejects a request with an id but no method', async () => {
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 3 }, 's');
    expect(res).toMatchObject({ id: 3, error: { code: -32600 } });
  });

  it.each([
    [{ name: 5 }],
    [{ name: ['pick'] }],
    [{ name: 'pick', arguments: [] }],
    [{ name: 'pick', arguments: 'x' }],
  ])('rejects malformed tools/call params %j with -32602', async (params) => {
    const res = await handleMCPMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params },
      's',
    );
    expect(res?.error?.code).toBe(-32602);
  });

  it('reports the caller-supplied server version', async () => {
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' }, 's', {
      version: '9.9.9',
      onInitialize: () => {},
    });
    expect((res?.result as { serverInfo: { version: string } }).serverInfo.version).toBe('9.9.9');
  });
});
