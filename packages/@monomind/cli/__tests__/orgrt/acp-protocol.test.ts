/**
 * Unit tests for ACP JSON-RPC 2.0 protocol helpers (acp-protocol.ts):
 * line decoding, encoding, command resolution, tool-kind & tool-call tracking,
 * usage parsing, stop-reason mapping, and permission evaluation.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentRunArgs } from '../../src/orgrt/agent-runner.js';
import {
  AcpJsonRpcDecoder,
  AcpToolTracker,
  encodeJsonRpc,
  mapAcpKindToToolKind,
  mapAcpStopReason,
  parseAcpUsage,
  resolveAcpCommand,
} from '../../src/orgrt/acp-protocol.js';
import { evaluateAcpPermission } from '../../src/orgrt/acp-permission.js';

function baseArgs(overrides: Partial<AgentRunArgs> = {}): AgentRunArgs {
  return {
    tools: [],
    prompt: (async function* () {
      yield 'hi';
    })(),
    systemPrompt: '',
    cwd: '/fake/acp-test',
    env: {},
    maxTurns: 10,
    ...overrides,
  };
}

describe('AcpJsonRpcDecoder', () => {
  it('decodes complete JSON-RPC lines and reassembles split chunks', () => {
    const d = new AcpJsonRpcDecoder();
    expect(d.feed('{"jsonrpc":"2.0","id":1')).toEqual([]);
    expect(d.feed(',"result":{"ok":true}}\n')).toEqual([
      { jsonrpc: '2.0', id: 1, result: { ok: true } },
    ]);
  });

  it('decodes multiple messages in one chunk and ignores non-JSON noise', () => {
    const d = new AcpJsonRpcDecoder();
    const out = d.feed('debug log line\n\n{"jsonrpc":"2.0","method":"session/update","params":{}}\n{"bad\n{"jsonrpc":"2.0","id":2,"result":{}}\n');
    expect(out).toEqual([
      { jsonrpc: '2.0', method: 'session/update', params: {} },
      { jsonrpc: '2.0', id: 2, result: {} },
    ]);
  });
});

describe('encodeJsonRpc', () => {
  it('writes newline-delimited JSON-RPC 2.0 frames', () => {
    const raw = encodeJsonRpc({ id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    expect(raw.endsWith('\n')).toBe(true);
    expect(JSON.parse(raw)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1 },
    });
  });
});

describe('resolveAcpCommand', () => {
  it('resolves array adapter_config.command from acpCommand', () => {
    const args = Object.assign(baseArgs(), { acpCommand: ['gemini', '--experimental-acp'] });
    expect(resolveAcpCommand(undefined, args)).toEqual({
      bin: 'gemini',
      argv: ['--experimental-acp'],
    });
  });

  it('resolves string command with flags', () => {
    const args = Object.assign(baseArgs(), { acpCommand: 'my-acp-agent --stdio' });
    expect(resolveAcpCommand(undefined, args)).toEqual({
      bin: 'my-acp-agent',
      argv: ['--stdio'],
    });
  });

  it('falls back to extras.command, constructor command, then env vars', () => {
    expect(
      resolveAcpCommand(undefined, baseArgs({ extras: { command: ['agent-a', '--acp'] } })),
    ).toEqual({ bin: 'agent-a', argv: ['--acp'] });
    expect(resolveAcpCommand(['agent-b', '--mode', 'acp'], baseArgs())).toEqual({
      bin: 'agent-b',
      argv: ['--mode', 'acp'],
    });
    expect(
      resolveAcpCommand(undefined, baseArgs({ env: { MONOMIND_ACP_COMMAND: 'agent-c --acp' } })),
    ).toEqual({ bin: 'agent-c', argv: ['--acp'] });
  });

  it('throws a clear error when no command is configured or contains NUL bytes', () => {
    expect(() => resolveAcpCommand(undefined, baseArgs())).toThrow(/adapter_config\.command/i);
    expect(() => resolveAcpCommand(['bad\0bin'], baseArgs())).toThrow(/invalid/i);
  });
});

describe('mapAcpKindToToolKind & AcpToolTracker', () => {
  it('maps ACP tool kinds to canonical ToolKind values', () => {
    expect(mapAcpKindToToolKind('read', 'read_file')).toBe('read');
    expect(mapAcpKindToToolKind('edit', 'edit_file')).toBe('edit');
    expect(mapAcpKindToToolKind('delete', 'rm')).toBe('patch');
    expect(mapAcpKindToToolKind('move', 'mv')).toBe('patch');
    expect(mapAcpKindToToolKind('search', 'grep')).toBe('search');
    expect(mapAcpKindToToolKind('execute', 'bash')).toBe('shell');
    expect(mapAcpKindToToolKind('fetch', 'curl')).toBe('web');
    expect(mapAcpKindToToolKind('other', 'mcp__github__list_prs')).toBe('mcp');
  });

  it('pairs tool_call start and tool_call_update end into AgentMessage pairs', () => {
    const tracker = new AcpToolTracker();
    const start = tracker.start(
      {
        toolCallId: 'tc-1',
        title: 'Run tests',
        kind: 'execute',
        rawInput: { command: 'pnpm test' },
      },
      'sess-1',
    );
    expect(start).toMatchObject({
      type: 'tool_use',
      session_id: 'sess-1',
      tool_use_id: 'tc-1',
      kind: 'shell',
      input: { command: 'pnpm test' },
    });
    // Duplicate start is ignored.
    expect(tracker.start({ toolCallId: 'tc-1', kind: 'execute' }, 'sess-1')).toBeNull();

    const ends = tracker.end(
      {
        toolCallId: 'tc-1',
        status: 'completed',
        rawOutput: { output: 'all 10 passed', exitCode: 0 },
      },
      'sess-1',
    );
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      type: 'tool_result',
      session_id: 'sess-1',
      tool_use_id: 'tc-1',
      is_error: false,
      exit_code: 0,
    });
    expect(ends[0].text).toContain('all 10 passed');
    // Duplicate end is ignored.
    expect(tracker.end({ toolCallId: 'tc-1', status: 'completed' }, 'sess-1')).toEqual([]);
  });

  it('synthesizes tool_use when a terminal update arrives without a prior start', () => {
    const tracker = new AcpToolTracker();
    const msgs = tracker.end(
      {
        toolCallId: 'tc-2',
        title: 'Read file',
        kind: 'read',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'ENOENT' } }],
      },
      'sess-1',
      true,
    );
    expect(msgs).toHaveLength(2);
    expect(msgs[0].type).toBe('tool_use');
    expect(msgs[1]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'tc-2',
      is_error: true,
      denied: true,
    });
  });
});

describe('parseAcpUsage & mapAcpStopReason', () => {
  it('parses camelCase, snake_case, and cost objects', () => {
    expect(
      parseAcpUsage({
        inputTokens: 120,
        outputTokens: 45,
        cachedReadTokens: 30,
        cachedWriteTokens: 10,
        cost: { amount: 0.0042, currency: 'USD' },
      }),
    ).toEqual({
      input_tokens: 120,
      output_tokens: 45,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 10,
      cost_usd: 0.0042,
    });
    expect(
      parseAcpUsage({
        input_tokens: 50,
        output_tokens: 20,
        cost_usd: 0.001,
      }),
    ).toEqual({
      input_tokens: 50,
      output_tokens: 20,
      cost_usd: 0.001,
    });
  });

  it('maps ACP stopReason values onto AgentMessage result subtypes', () => {
    expect(mapAcpStopReason('end_turn')).toEqual({ subtype: 'success', isError: false });
    expect(mapAcpStopReason('max_tokens')).toEqual({ subtype: 'error_max_turns', isError: false });
    expect(mapAcpStopReason('max_turn_requests')).toEqual({
      subtype: 'error_max_turns',
      isError: false,
    });
    expect(mapAcpStopReason('cancelled')).toEqual({ subtype: 'interrupted', isError: false });
    expect(mapAcpStopReason('refusal')).toEqual({ subtype: 'error_refusal', isError: true });
  });
});

describe('evaluateAcpPermission', () => {
  const options = [
    { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'opt-allow-always', name: 'Allow always', kind: 'allow_always' },
    { optionId: 'opt-reject-once', name: 'Reject once', kind: 'reject_once' },
  ];

  it('auto-approves under access: full', async () => {
    const res = await evaluateAcpPermission(
      { toolCall: { toolCallId: 'c1', kind: 'execute', title: 'Bash' }, options },
      baseArgs({ access: 'full' }),
    );
    expect(res.allowed).toBe(true);
    expect(res.outcome).toEqual({ outcome: 'selected', optionId: 'opt-allow-always' });
  });

  it('delegates to canUseTool and selects allow_once / reject_once', async () => {
    const canUseTool = vi
      .fn()
      .mockResolvedValueOnce({ behavior: 'allow' })
      .mockResolvedValueOnce({ behavior: 'deny', message: 'blocked by policy' });

    const allowRes = await evaluateAcpPermission(
      {
        toolCall: {
          toolCallId: 'c2',
          kind: 'edit',
          title: 'Edit: src/a.ts',
          rawInput: { file_path: 'src/a.ts' },
        },
        options,
      },
      baseArgs({ canUseTool }),
    );
    expect(allowRes.allowed).toBe(true);
    expect(allowRes.outcome).toEqual({ outcome: 'selected', optionId: 'opt-allow-once' });
    expect(canUseTool).toHaveBeenCalledWith(
      'Edit',
      { file_path: 'src/a.ts' },
      { toolUseId: 'c2' },
    );

    const denyRes = await evaluateAcpPermission(
      {
        toolCall: {
          toolCallId: 'c3',
          kind: 'execute',
          title: 'Bash',
          rawInput: { command: 'rm -rf /' },
        },
        options,
      },
      baseArgs({ canUseTool }),
    );
    expect(denyRes.allowed).toBe(false);
    expect(denyRes.reason).toBe('blocked by policy');
    expect(denyRes.outcome).toEqual({ outcome: 'selected', optionId: 'opt-reject-once' });
  });

  it('fails closed for mutating tools when neither full access nor canUseTool is provided', async () => {
    const res = await evaluateAcpPermission(
      { toolCall: { toolCallId: 'c4', kind: 'execute', title: 'Bash' }, options },
      baseArgs(),
    );
    expect(res.allowed).toBe(false);
    expect(res.outcome).toEqual({ outcome: 'selected', optionId: 'opt-reject-once' });
  });
});
