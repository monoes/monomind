/**
 * SDK-options snapshot tests for coder mode (#356), through the real
 * ClaudeAgentRunner (mocked queryFn — no real SDK/CLI calls). Proves:
 *  - the default (`settingSources` unset, matching every existing caller
 *    including session.ts/org runtime) sends the exact pre-#356 options —
 *    this is the "byte-identical default path" the issue requires.
 *  - a non-empty `settingSources` produces the coder-mode options and the
 *    new `status` AgentMessage, gated so it never fires on the default path.
 */

import { describe, expect, it } from 'vitest';
import { ClaudeAgentRunner } from '../orgrt/agent-runner.js';
import { resolveProviderEnv } from '../orgrt/provider.js';

function makePrompt(text = 'hello') {
  return (async function* () {
    yield {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: undefined,
    };
  })();
}

function baseArgs(overrides: Record<string, unknown> = {}) {
  return {
    tools: [],
    prompt: makePrompt(),
    systemPrompt: 'be helpful',
    cwd: '/tmp',
    env: {},
    maxTurns: 5,
    ...overrides,
  } as any;
}

function scriptedStream(messages: any[]) {
  return (async function* () {
    for (const m of messages) yield m;
  })();
}

const successResult = {
  type: 'result',
  session_id: 's1',
  subtype: 'success',
  is_error: false,
  usage: { input_tokens: 1, output_tokens: 1 },
};

describe('ClaudeAgentRunner settingSources SDK options (#356)', () => {
  it('settingSources unset (every pre-#356 caller): byte-identical to the old hard-coded options', async () => {
    let capturedOptions: any;
    const mockQueryFn = (args: any) => {
      capturedOptions = args.options;
      return scriptedStream([successResult]);
    };
    const runner = new ClaudeAgentRunner(mockQueryFn as any);
    const messages: any[] = [];
    for await (const m of runner.run(baseArgs())) messages.push(m);

    expect(capturedOptions.settingSources).toEqual([]);
    expect(capturedOptions.strictMcpConfig).toBe(true);
    expect(capturedOptions.mcpServers).toEqual({ org: expect.anything() });
    expect(capturedOptions.systemPrompt).toBe('be helpful'); // plain string, not a preset object
    // No status events on the default path, ever.
    expect(messages.some((m) => m.type === 'status')).toBe(false);
  });

  it('settingSources: [] explicitly is identical to unset', async () => {
    let capturedOptions: any;
    const mockQueryFn = (args: any) => {
      capturedOptions = args.options;
      return scriptedStream([successResult]);
    };
    const runner = new ClaudeAgentRunner(mockQueryFn as any);
    for await (const _ of runner.run(baseArgs({ settingSources: [] }))) {
      // drain
    }
    expect(capturedOptions.settingSources).toEqual([]);
    expect(capturedOptions.strictMcpConfig).toBe(true);
    expect(capturedOptions.systemPrompt).toBe('be helpful');
  });

  it("settingSources: ['user','project','local'] with no caller tools: relaxed MCP config, preset+append system prompt, no mcpServers override", async () => {
    let capturedOptions: any;
    const mockQueryFn = (args: any) => {
      capturedOptions = args.options;
      return scriptedStream([successResult]);
    };
    const runner = new ClaudeAgentRunner(mockQueryFn as any);
    for await (const _ of runner.run(baseArgs({ settingSources: ['user', 'project', 'local'] }))) {
      // drain
    }
    expect(capturedOptions.settingSources).toEqual(['user', 'project', 'local']);
    expect(capturedOptions.strictMcpConfig).toBe(false);
    expect(capturedOptions.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: 'be helpful',
    });
    expect('mcpServers' in capturedOptions).toBe(false);
  });

  it('settingSources non-empty WITH caller tools: the org MCP server is still merged in', async () => {
    let capturedOptions: any;
    const mockQueryFn = (args: any) => {
      capturedOptions = args.options;
      return scriptedStream([successResult]);
    };
    const runner = new ClaudeAgentRunner(mockQueryFn as any);
    const tools = [
      {
        name: 'x',
        description: 'x',
        schema: {},
        handler: async () => ({ text: 'ok' }),
      },
    ];
    for await (const _ of runner.run(baseArgs({ settingSources: ['project'], tools }))) {
      // drain
    }
    expect(capturedOptions.mcpServers).toEqual({ org: expect.anything() });
  });

  it('#723: --env values reach the spawned claude process, next to the inherited env', async () => {
    let capturedOptions: any;
    const mockQueryFn = (args: any) => {
      capturedOptions = args.options;
      return scriptedStream([successResult]);
    };
    const runner = new ClaudeAgentRunner(mockQueryFn as any);
    const env = { ENABLE_TOOL_SEARCH: 'false', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' };
    for await (const _ of runner.run(baseArgs({ settingSources: ['project'], env }))) {
      // drain
    }
    expect(capturedOptions.env).toMatchObject({ ...env, PATH: process.env.PATH });
  });

  it('emits status:initializing immediately, then status:ready from system/init, only when settingSources is non-empty', async () => {
    const mockQueryFn = () =>
      scriptedStream([
        {
          type: 'system',
          subtype: 'init',
          session_id: 's1',
          mcp_servers: [{ name: 'monomind', status: 'connected' }],
        },
        {
          type: 'assistant',
          session_id: 's1',
          message: { content: [{ type: 'text', text: 'hi' }] },
        },
        successResult,
      ]);
    const runner = new ClaudeAgentRunner(mockQueryFn as any);
    const messages: any[] = [];
    for await (const m of runner.run(baseArgs({ settingSources: ['project'] }))) messages.push(m);

    const statuses = messages.filter((m) => m.type === 'status');
    expect(statuses).toHaveLength(2);
    expect(statuses[0]).toMatchObject({ type: 'status', phase: 'initializing' });
    expect(statuses[1]).toMatchObject({
      type: 'status',
      phase: 'ready',
      mcp_servers: [{ name: 'monomind', status: 'connected' }],
    });
  });

  it('a system/init message is silently ignored (no status event) when settingSources is unset — org runtime unchanged', async () => {
    const mockQueryFn = () =>
      scriptedStream([
        { type: 'system', subtype: 'init', session_id: 's1', mcp_servers: [] },
        successResult,
      ]);
    const runner = new ClaudeAgentRunner(mockQueryFn as any);
    const messages: any[] = [];
    for await (const m of runner.run(baseArgs())) messages.push(m);

    expect(messages.some((m) => m.type === 'status')).toBe(false);
  });

  it('sets CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 when settingSources is empty and omits it when non-empty', async () => {
    const saved = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
    delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
    try {
      let isolatedEnv: Record<string, string | undefined> | undefined;
      let coderEnv: Record<string, string | undefined> | undefined;

      const runner1 = new ClaudeAgentRunner(((args: any) => {
        isolatedEnv = args.options.env;
        return scriptedStream([successResult]);
      }) as any);
      for await (const _ of runner1.run(baseArgs({ settingSources: [] }))) {
        // drain
      }

      const runner2 = new ClaudeAgentRunner(((args: any) => {
        coderEnv = args.options.env;
        return scriptedStream([successResult]);
      }) as any);
      for await (const _ of runner2.run(baseArgs({ settingSources: ['user', 'project'] }))) {
        // drain
      }

      expect(isolatedEnv?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
      expect(coderEnv?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
      else process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = saved;
    }
  });

  it('lets an explicit CLAUDE_CODE_DISABLE_AUTO_MEMORY from args.env or parent env override the default', async () => {
    const saved = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
    delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
    try {
      let argsOverrideEnv: Record<string, string | undefined> | undefined;
      const runner1 = new ClaudeAgentRunner(((args: any) => {
        argsOverrideEnv = args.options.env;
        return scriptedStream([successResult]);
      }) as any);
      for await (const _ of runner1.run(
        baseArgs({ settingSources: [], env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0' } }),
      )) {
        // drain
      }
      expect(argsOverrideEnv?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('0');

      process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '0';
      let inheritedEnv: Record<string, string | undefined> | undefined;
      const runner2 = new ClaudeAgentRunner(((args: any) => {
        inheritedEnv = args.options.env;
        return scriptedStream([successResult]);
      }) as any);
      for await (const _ of runner2.run(baseArgs({ settingSources: [], env: {} }))) {
        // drain
      }
      expect(inheritedEnv?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('0');

      let orgProviderEnv: Record<string, string | undefined> | undefined;
      const runner3 = new ClaudeAgentRunner(((args: any) => {
        orgProviderEnv = args.options.env;
        return scriptedStream([successResult]);
      }) as any);
      for await (const _ of runner3.run(
        baseArgs({ settingSources: [], env: resolveProviderEnv(undefined, process.env) }),
      )) {
        // drain
      }
      expect(orgProviderEnv?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('0');
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
      else process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = saved;
    }
  });

  it('treats an empty inherited CLAUDE_CODE_DISABLE_AUTO_MEMORY as unset so the default applies', async () => {
    const saved = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
    process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '';
    try {
      let directEnv: Record<string, string | undefined> | undefined;
      const runner1 = new ClaudeAgentRunner(((args: any) => {
        directEnv = args.options.env;
        return scriptedStream([successResult]);
      }) as any);
      for await (const _ of runner1.run(baseArgs({ settingSources: [], env: {} }))) {
        // drain
      }
      expect(directEnv?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');

      let providerEnv: Record<string, string | undefined> | undefined;
      const runner2 = new ClaudeAgentRunner(((args: any) => {
        providerEnv = args.options.env;
        return scriptedStream([successResult]);
      }) as any);
      for await (const _ of runner2.run(
        baseArgs({ settingSources: [], env: resolveProviderEnv(undefined, process.env) }),
      )) {
        // drain
      }
      expect(providerEnv?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
      else process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = saved;
    }
  });
});
