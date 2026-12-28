import { afterEach, describe, expect, it, vi } from 'vitest';

describe('MCP lazy-load concurrency', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('concurrent hasTool calls for the same cold category both resolve true', async () => {
    vi.resetModules();
    const { hasTool } = await import('../mcp-client.js');

    const [a, b] = await Promise.all([hasTool('monograph_query'), hasTool('monograph_impact')]);
    expect([a, b]).toEqual([true, true]);
  });

  it('concurrent tools/call for the same cold category never fails with Tool not found', async () => {
    vi.resetModules();
    const { handleMCPMessage } = await import('../mcp-stdio-handler.js');

    const [r1, r2] = await Promise.all([
      handleMCPMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'monograph_query', arguments: {} },
        },
        'cold-race',
      ),
      handleMCPMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'monograph_impact', arguments: {} },
        },
        'cold-race',
      ),
    ]);

    expect(r1?.error).toBeUndefined();
    expect(r2?.error).toBeUndefined();
  });

  it('retries a category whose loader previously rejected', async () => {
    vi.resetModules();
    const registry = await import('../mcp-client-registry.js');

    let attempts = 0;
    const saved = registry.CATEGORY_LOADERS.pick;
    registry.CATEGORY_LOADERS.pick = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient load failure');
      return [
        {
          name: 'pick_retry_test',
          description: 'test tool',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => ({ ok: true }),
        },
      ];
    };

    try {
      await expect(registry.ensureCategory('pick')).rejects.toThrow('transient load failure');
      expect(registry.isCategoryLoaded('pick')).toBe(false);

      await registry.ensureCategory('pick');
      expect(attempts).toBe(2);
      expect(registry.isCategoryLoaded('pick')).toBe(true);
      expect(registry.TOOL_REGISTRY.has('pick_retry_test')).toBe(true);
    } finally {
      registry.CATEGORY_LOADERS.pick = saved;
    }
  });

  it('concurrent tools/list calls on a cold process both return the full roster', async () => {
    vi.resetModules();
    const { handleMCPMessage } = await import('../mcp-stdio-handler.js');

    const [r1, r2] = await Promise.all([
      handleMCPMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'cold-list'),
      handleMCPMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'cold-list'),
    ]);

    const tools1 = ((r1?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
      (t) => t.name,
    );
    const tools2 = ((r2?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
      (t) => t.name,
    );
    expect(tools1.length).toBeGreaterThan(0);
    expect(tools2).toEqual(tools1);
  });

  it('concurrent ensureAllLoaded calls both wait until all categories are registered', async () => {
    vi.resetModules();
    const registry = await import('../mcp-client-registry.js');

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const saved = registry.CATEGORY_LOADERS.pick;
    registry.CATEGORY_LOADERS.pick = async () => {
      await gate;
      return [
        {
          name: 'pick_all_loaded_test',
          description: 'test tool',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => ({ ok: true }),
        },
      ];
    };

    try {
      const p1 = registry.ensureAllLoaded();
      const p2 = registry.ensureAllLoaded();
      let p2Done = false;
      void p2.then(() => {
        p2Done = true;
      });
      await Promise.resolve();
      expect(p2Done).toBe(false);
      release();
      await Promise.all([p1, p2]);
      expect(registry.TOOL_REGISTRY.has('pick_all_loaded_test')).toBe(true);
    } finally {
      release();
      registry.CATEGORY_LOADERS.pick = saved;
    }
  });

  it('one failing core category does not break tools/list, logs the failure, and retries later', async () => {
    vi.resetModules();
    const registry = await import('../mcp-client-registry.js');
    const { handleMCPMessage } = await import('../mcp-stdio-handler.js');

    let failKnowledge = true;
    const saved = registry.CATEGORY_LOADERS.knowledge;
    registry.CATEGORY_LOADERS.knowledge = async () => {
      if (failKnowledge) throw new Error('broken knowledge module');
      return saved();
    };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const first = await handleMCPMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 's');
      expect(first?.error).toBeUndefined();
      const firstNames = ((first?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
        (t) => t.name,
      );
      expect(firstNames).toContain('monograph_query');
      expect(firstNames).not.toContain('knowledge_search');
      expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/knowledge.*broken/i);

      failKnowledge = false;
      const second = await handleMCPMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, 's');
      expect(second?.error).toBeUndefined();
      const secondNames = (
        (second?.result as { tools?: Array<{ name: string }> })?.tools ?? []
      ).map((t) => t.name);
      expect(secondNames).toContain('knowledge_search');
    } finally {
      registry.CATEGORY_LOADERS.knowledge = saved;
    }
  });

  it('ensureAllLoaded serves loaded categories when one fails, logs it, and retries later', async () => {
    vi.resetModules();
    const registry = await import('../mcp-client-registry.js');

    let failPick = true;
    const saved = registry.CATEGORY_LOADERS.pick;
    registry.CATEGORY_LOADERS.pick = async () => {
      if (failPick) throw new Error('broken pick module');
      return [
        {
          name: 'pick_recovered_all',
          description: 'recovered',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => ({ ok: true }),
        },
      ];
    };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await registry.ensureAllLoaded();
      expect(registry.TOOL_REGISTRY.has('monograph_query')).toBe(true);
      expect(registry.isCategoryLoaded('pick')).toBe(false);
      expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/pick.*broken/i);

      failPick = false;
      await registry.ensureAllLoaded();
      expect(registry.isCategoryLoaded('pick')).toBe(true);
      expect(registry.TOOL_REGISTRY.has('pick_recovered_all')).toBe(true);
    } finally {
      registry.CATEGORY_LOADERS.pick = saved;
    }
  });

  it('tools/list with toolsets isolates a failing category and retries when it recovers', async () => {
    vi.resetModules();
    const registry = await import('../mcp-client-registry.js');
    const { handleMCPMessage } = await import('../mcp-stdio-handler.js');

    let failMemory = true;
    const saved = registry.CATEGORY_LOADERS.memory;
    registry.CATEGORY_LOADERS.memory = async () => {
      if (failMemory) throw new Error('broken memory module');
      return saved();
    };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const first = await handleMCPMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 's', {
        toolsets: ['memory', 'knowledge'],
      });
      expect(first?.error).toBeUndefined();
      const firstNames = ((first?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
        (t) => t.name,
      );
      expect(firstNames).toContain('knowledge_search');
      expect(firstNames).not.toContain('memory_core_patch');
      expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/memory.*broken/i);

      failMemory = false;
      const second = await handleMCPMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, 's', {
        toolsets: ['memory', 'knowledge'],
      });
      expect(second?.error).toBeUndefined();
      const secondNames = (
        (second?.result as { tools?: Array<{ name: string }> })?.tools ?? []
      ).map((t) => t.name);
      expect(secondNames).toContain('knowledge_search');
      expect(secondNames).toContain('memory_core_patch');
    } finally {
      registry.CATEGORY_LOADERS.memory = saved;
    }
  });

  it('logs a failing category once per process and again only when its error text changes', async () => {
    vi.resetModules();
    const registry = await import('../mcp-client-registry.js');
    const { handleMCPMessage } = await import('../mcp-stdio-handler.js');

    let errText = 'disk error alpha';
    const saved = registry.CATEGORY_LOADERS.memory;
    registry.CATEGORY_LOADERS.memory = async () => {
      throw new Error(errText);
    };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await handleMCPMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 's', {
        toolsets: ['memory', 'knowledge'],
      });
      await handleMCPMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, 's', {
        toolsets: ['memory', 'knowledge'],
      });
      await handleMCPMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, 's', {
        toolsets: ['memory', 'knowledge'],
      });

      const memoryLogs = () =>
        errSpy.mock.calls.map((c) => c.join(' ')).filter((line) => line.includes("'memory'"));
      expect(memoryLogs()).toHaveLength(1);
      expect(memoryLogs()[0]).toContain('disk error alpha');

      errText = 'disk error beta';
      await handleMCPMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, 's', {
        toolsets: ['memory', 'knowledge'],
      });
      await handleMCPMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, 's', {
        toolsets: ['memory', 'knowledge'],
      });

      expect(memoryLogs()).toHaveLength(2);
      expect(memoryLogs()[1]).toContain('disk error beta');
    } finally {
      registry.CATEGORY_LOADERS.memory = saved;
    }
  });
});
