/** The freshness note does not depend on the answer, so it must not wait for it. */
import { describe, expect, it, vi } from 'vitest';

const events: string[] = [];

vi.mock('../mcp-tools/monograph/freshness.js', () => ({
  freshnessLine: async () => {
    events.push('freshness started');
    return 'Index not fresh (stale): test.';
  },
}));
vi.mock('../mcp-tools/monograph/index-location.js', () => ({
  resolveIndex: async () => ({ dbPath: '/nowhere/monograph.db', shared: false }),
  sharedIndexNotice: async () => '',
  sourceRootOf: (p: string) => p,
}));

const { guardIndexTool } = await import('../mcp-tools/monograph/index-guard.js');

const tool = (handler: () => Promise<unknown>) =>
  guardIndexTool({
    name: 'monograph_query',
    description: '',
    inputSchema: { type: 'object', properties: {} },
    handler,
  });

describe('guardIndexTool', () => {
  it('checks freshness while the tool is still reading, and keeps the note last', async () => {
    events.length = 0;
    const result = await tool(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      events.push('tool finished');
      return { content: [{ type: 'text', text: 'answer' }] };
    }).handler({}, {} as never);

    expect(events).toEqual(['freshness started', 'tool finished']);
    expect(result).toEqual({
      content: [{ type: 'text', text: 'answer\n\nIndex not fresh (stale): test.' }],
    });
  });

  it('still reports a failing tool', async () => {
    const failing = tool(async () => {
      throw new Error('boom');
    });
    await expect(failing.handler({}, {} as never)).rejects.toThrow(/boom|index/i);
  });
});
