import { afterEach, describe, expect, it, vi } from 'vitest';

describe('memory_core_patch lazy @monoes/memory import', () => {
  afterEach(() => {
    vi.doUnmock('@monoes/memory');
    vi.resetModules();
  });

  it('tools/list still returns the roster when @monoes/memory is unresolvable', async () => {
    vi.resetModules();
    vi.doMock('@monoes/memory', () => {
      throw new Error("Cannot find package '@monoes/memory'");
    });

    const { handleMCPMessage } = await import('../mcp-stdio-handler.js');
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'no-mem');

    expect(res?.error).toBeUndefined();
    const names = ((res?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
      (t) => t.name,
    );
    expect(names.length).toBeGreaterThan(0);
    expect(names).toContain('memory_core_patch');
  });

  it('calling memory_core_patch returns a clear error when @monoes/memory is unresolvable', async () => {
    vi.resetModules();
    vi.doMock('@monoes/memory', () => {
      throw new Error("Cannot find package '@monoes/memory'");
    });

    const { memoryCorePatch } = await import('../mcp-tools/memory-core-block-tools.js');
    const result = (await memoryCorePatch.handler({ mode: 'read' })) as {
      success: boolean;
      error?: string;
    };

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/@monoes\/memory/);
  });
});
