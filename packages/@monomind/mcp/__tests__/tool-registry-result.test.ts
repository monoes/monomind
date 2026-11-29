/**
 * ToolRegistry.execute: a handler that already returns an MCP result
 * ({ content: [...], isError }) is passed through unchanged, so a failed
 * tool stays failed over HTTP/WS; plain results are still wrapped as text.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createToolRegistry } from '../src/tool-registry.js';
import type { ILogger } from '../src/types.js';

const logger = (): ILogger => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('ToolRegistry.execute result shape', () => {
  let registry: ReturnType<typeof createToolRegistry>;

  beforeEach(() => {
    registry = createToolRegistry(logger());
  });

  it('keeps an MCP-shaped handler result as is, including isError', async () => {
    const failed = { content: [{ type: 'text', text: 'it broke' }], isError: true };
    registry.register({
      name: 'failing-tool',
      description: 'Returns an MCP error result',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => failed,
    });

    expect(await registry.execute('failing-tool', {})).toEqual(failed);
  });

  it('still wraps a plain handler result as text', async () => {
    registry.register({
      name: 'plain-tool',
      description: 'Returns a plain object',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ ok: true }),
    });

    const result = await registry.execute('plain-tool', {});
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text as string)).toEqual({ ok: true });
  });
});
