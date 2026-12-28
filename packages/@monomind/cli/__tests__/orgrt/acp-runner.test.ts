/**
 * Integration tests for AcpAgentRunner against a fake in-process ACP agent
 * speaking JSON-RPC 2.0 over stdio, plus registry / OrgDefSchema coverage.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AcpAgentRunner } from '../../src/orgrt/acp-runner.js';
import type { AcpRunArgs } from '../../src/orgrt/acp-types.js';
import type { AgentMessage, OrgToolDef } from '../../src/orgrt/agent-runner.js';
import { OrgBus } from '../../src/orgrt/bus.js';
import { CodexAgentRunner } from '../../src/orgrt/codex-runner.js';
import { Mailbox } from '../../src/orgrt/mailbox.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { runnerSpec } from '../../src/orgrt/runner-registry.js';
import { resolveRunner } from '../../src/orgrt/runner-resolve.js';
import { sessionRunArgs } from '../../src/orgrt/session-stream.js';
import { type BusEvent, OrgDefSchema } from '../../src/orgrt/types.js';
import { VercelAgentRunner } from '../../src/orgrt/vercel-runner.js';
import { createFakeAcpAgent } from './acp-fake-agent.js';

async function* prompts(...texts: string[]): AsyncGenerator<string> {
  for (const t of texts) yield t;
}

async function collect(iter: AsyncIterable<AgentMessage>): Promise<AgentMessage[]> {
  const out: AgentMessage[] = [];
  for await (const m of iter) out.push(m);
  return out;
}

describe('AcpAgentRunner — fake in-process ACP agent', () => {
  let tmpDir: string;
  let bus: OrgBus;
  let busEvents: BusEvent[];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'acp-test-'));
    bus = new OrgBus('test-org', 'run-acp-1', tmpDir);
    busEvents = [];
    bus.subscribe((e) => busEvents.push(e));
  });

  afterEach(async () => {
    await bus.seal();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeArgs(overrides: Partial<AcpRunArgs> = {}): AcpRunArgs {
    return {
      tools: [],
      prompt: prompts('Hello ACP'),
      systemPrompt: 'You are a helpful specialist.',
      cwd: tmpDir,
      env: { MONOMIND_ORG_ROLE: 'dev' },
      maxTurns: 10,
      acpCommand: ['fake-acp-agent', '--acp'],
      acpBus: bus,
      acpRoleId: 'dev',
      ...overrides,
    };
  }

  it('completes initialize -> session/new -> session/prompt and maps session, turn, and usage onto AgentMessage + OrgBus', async () => {
    const fake = createFakeAcpAgent({ sessionId: 'sess-xyz' });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });

    const msgs = await collect(runner.run(makeArgs()));

    expect(fake.getSpawned()?.command).toBe('fake-acp-agent');
    expect(fake.getSpawned()?.argv).toEqual(['--acp']);
    expect(fake.received.map((m) => m.method)).toEqual([
      'initialize',
      'session/new',
      'session/prompt',
    ]);

    const assistant = msgs.filter((m) => m.type === 'assistant');
    expect(assistant).toHaveLength(1);
    expect(assistant[0].session_id).toBe('sess-xyz');
    expect(assistant[0].text).toContain('Hello ACP');

    const result = msgs.find((m) => m.type === 'result');
    expect(result).toMatchObject({
      type: 'result',
      session_id: 'sess-xyz',
      subtype: 'success',
      is_error: false,
      input_tokens: 12,
      output_tokens: 8,
      cost_usd: 0.001,
    });

    expect(busEvents.some((e) => e.type === 'status' && e.reason === 'acp-session')).toBe(true);
    expect(busEvents.some((e) => e.type === 'status' && e.reason === 'acp-turn')).toBe(true);
  });

  it('streams incremental assistant chunks when extras.includePartialMessages is true', async () => {
    const fake = createFakeAcpAgent({
      onPrompt: ({ id, sessionId, notify, respond }) => {
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Part 1 ' },
          },
        });
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Part 2' },
          },
        });
        respond(id, { stopReason: 'end_turn' });
      },
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });

    const msgs = await collect(runner.run(makeArgs({ extras: { includePartialMessages: true } })));
    const texts = msgs.filter((m) => m.type === 'assistant').map((m) => m.text);
    expect(texts.length).toBeGreaterThanOrEqual(2);
    expect(texts.join('')).toBe('Part 1 Part 2');
  });

  it('maps ACP tool_call, tool_call_update, and session/request_permission approvals onto AgentMessage and OrgBus', async () => {
    const canUseTool = vi
      .fn()
      .mockResolvedValueOnce({ behavior: 'allow' })
      .mockResolvedValueOnce({ behavior: 'deny', message: 'shell blocked' });

    const permOutcomes: unknown[] = [];
    const fake = createFakeAcpAgent({
      onPrompt: async ({ id, sessionId, notify, request, respond }) => {
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-read',
            title: 'Read: README.md',
            kind: 'read',
            status: 'pending',
            rawInput: { file_path: 'README.md' },
          },
        });
        const resp1 = await request('session/request_permission', {
          sessionId,
          toolCall: {
            toolCallId: 'call-read',
            title: 'Read: README.md',
            kind: 'read',
            rawInput: { file_path: 'README.md' },
          },
          options: [
            { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
          ],
        });
        permOutcomes.push(resp1.result?.outcome);
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-read',
            status: 'completed',
            rawOutput: 'file body',
          },
        });

        const resp2 = await request('session/request_permission', {
          sessionId,
          toolCall: {
            toolCallId: 'call-exec',
            title: 'Bash',
            kind: 'execute',
            rawInput: { command: 'rm -rf /' },
          },
          options: [
            { optionId: 'allow-2', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-2', name: 'Reject once', kind: 'reject_once' },
          ],
        });
        permOutcomes.push(resp2.result?.outcome);
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-exec',
            status: 'failed',
            rawOutput: 'rejected',
          },
        });

        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
        });
        respond(id, { stopReason: 'end_turn' });
      },
    });

    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });
    const msgs = await collect(runner.run(makeArgs({ canUseTool })));

    expect(permOutcomes).toEqual([
      { outcome: 'selected', optionId: 'allow-1' },
      { outcome: 'selected', optionId: 'reject-2' },
    ]);

    const toolUses = msgs.filter((m) => m.type === 'tool_use');
    expect(toolUses.map((t) => t.tool_use_id)).toEqual(['call-read', 'call-exec']);

    const toolResults = msgs.filter((m) => m.type === 'tool_result');
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).toMatchObject({
      tool_use_id: 'call-read',
      is_error: false,
      text: 'file body',
    });
    expect(toolResults[1]).toMatchObject({
      tool_use_id: 'call-exec',
      is_error: true,
      denied: true,
    });

    // When canUseTool is provided in scoped mode, the caller's policy engine
    // records 'tool' decisions; the ACP bridge does not emit a duplicate one.
    const approvalBus = busEvents.filter(
      (e) => e.type === 'tool' && e.data?.acp_permission === true,
    );
    expect(approvalBus).toHaveLength(0);
    expect(canUseTool).toHaveBeenCalledTimes(2);
    expect(busEvents.filter((e) => e.type === 'tool_activity').length).toBeGreaterThanOrEqual(4);
  });

  it('records ACP permission decisions on OrgBus when no policy canUseTool is attached', async () => {
    const fake = createFakeAcpAgent({
      onPrompt: async ({ id, sessionId, request, respond }) => {
        await request('session/request_permission', {
          sessionId,
          toolCall: { toolCallId: 'c-read', kind: 'read', title: 'Read' },
          options: [
            { optionId: 'a1', kind: 'allow_once' },
            { optionId: 'r1', kind: 'reject_once' },
          ],
        });
        await request('session/request_permission', {
          sessionId,
          toolCall: { toolCallId: 'c-exec', kind: 'execute', title: 'Bash' },
          options: [
            { optionId: 'a2', kind: 'allow_once' },
            { optionId: 'r2', kind: 'reject_once' },
          ],
        });
        respond(id, { stopReason: 'end_turn' });
      },
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });
    await collect(runner.run(makeArgs()));

    const approvalBus = busEvents.filter(
      (e) => e.type === 'tool' && e.data?.acp_permission === true,
    );
    expect(approvalBus).toHaveLength(2);
    expect(approvalBus[0].decision).toBe('allow');
    expect(approvalBus[1].decision).toBe('deny');
  });

  it('resumes an existing session via session/load and ignores replayed history updates', async () => {
    const fake = createFakeAcpAgent({
      replayOnLoad: [
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'OLD HISTORY SHOULD BE IGNORED' },
        },
      ],
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });

    const msgs = await collect(runner.run(makeArgs({ resume: 'sess-prev-42' })));
    expect(fake.received.map((m) => m.method)).toEqual([
      'initialize',
      'session/load',
      'session/prompt',
    ]);
    expect(fake.received[1].params?.sessionId).toBe('sess-prev-42');

    const allText = msgs
      .filter((m) => m.type === 'assistant')
      .map((m) => m.text)
      .join('');
    expect(allText).not.toContain('OLD HISTORY');
    expect(allText).toContain('Hello ACP');
    expect(msgs.find((m) => m.type === 'result')?.session_id).toBe('sess-prev-42');
  });

  it('executes org tools via the fence protocol across follow-up session/prompt rounds', async () => {
    const handler = vi.fn().mockResolvedValue({ text: 'sent to boss' });
    const orgSend: OrgToolDef = {
      name: 'org_send',
      description: 'Send mail to another role',
      schema: { to: z.string(), body: z.string() },
      handler,
    };

    const fake = createFakeAcpAgent({
      onPrompt: ({ id, sessionId, text, turnIndex, notify, respond }) => {
        if (turnIndex === 0) {
          notify('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Notifying boss.\n```tool_call\n{"name":"org_send","arguments":{"to":"boss","body":"done"}}\n```',
              },
            },
          });
          respond(id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } });
        } else {
          expect(text).toContain('sent to boss');
          notify('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'All finished.' },
            },
          });
          respond(id, { stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 4 } });
        }
      },
    });

    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });
    const msgs = await collect(runner.run(makeArgs({ tools: [orgSend] })));

    expect(handler).toHaveBeenCalledWith({ to: 'boss', body: 'done' });
    expect(msgs.find((m) => m.type === 'result')).toMatchObject({
      input_tokens: 25,
      output_tokens: 9,
    });
  });

  it('enforces maxTurns via session/cancel and forwards usage_update/plan/mode updates to OrgBus', async () => {
    const cancelled: string[] = [];
    const fake = createFakeAcpAgent({
      onCancel: (sid) => cancelled.push(sid),
      onPrompt: ({ id, sessionId, notify, respond }) => {
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'in_progress' }] },
        });
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'code' },
        });
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'usage_update', inputTokens: 40, outputTokens: 10 },
        });
        // Step 1: tool call + completion
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: 'Read' },
        });
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: 'ok' },
        });
        // Step 2 exceeds maxTurns: 1 -> runner emits session/cancel
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step 2' } },
        });
        respond(id, { stopReason: 'cancelled' });
      },
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });
    const msgs = await collect(runner.run(makeArgs({ maxTurns: 1 })));

    expect(cancelled).toEqual(['acp-sess-1']);
    expect(msgs.find((m) => m.type === 'result')).toMatchObject({
      subtype: 'error_max_turns',
      input_tokens: 40,
      output_tokens: 10,
    });
    expect(busEvents.some((e) => e.reason === 'acp-plan')).toBe(true);
    expect(busEvents.some((e) => e.reason === 'acp-mode')).toBe(true);
  });

  it('sends session/cancel on AbortSignal and strips ambient ANTHROPIC_* env vars', async () => {
    const keyVar = ['ANTHROPIC', 'API', 'KEY'].join('_');
    const prevVal = process.env[keyVar];
    process.env[keyVar] = 'monomind-test-sentinel-ambient';
    try {
      const ac = new AbortController();
      const cancelled: string[] = [];
      const fake = createFakeAcpAgent({
        onPrompt: () => {
          setTimeout(() => ac.abort(), 15);
        },
        onCancel: (sid) => cancelled.push(sid),
      });
      const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });

      await expect(collect(runner.run(makeArgs({ signal: ac.signal })))).rejects.toThrow(/abort/i);
      expect(fake.getSpawned()?.env?.[keyVar]).toBeUndefined();
      expect(cancelled).toEqual(['acp-sess-1']);
    } finally {
      if (prevVal === undefined) delete process.env[keyVar];
      else process.env[keyVar] = prevVal;
    }
  });

  it('replies with JSON-RPC method-not-found to unsupported agent->client requests without hanging', async () => {
    let clientErrCode: number | undefined;
    const fake = createFakeAcpAgent({
      onPrompt: async ({ id, sessionId, notify, request, respond }) => {
        const res = await request('fs/read_text_file', { path: '/etc/passwd' });
        clientErrCode = res.error?.code;
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        });
        respond(id, { stopReason: 'end_turn' });
      },
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });
    const msgs = await collect(runner.run(makeArgs()));
    expect(clientErrCode).toBe(-32601);
    expect(msgs.find((m) => m.type === 'result')?.subtype).toBe('success');
  });

  it('passes args.model via session/set_config_option using the advertised model configId', async () => {
    const fake = createFakeAcpAgent({
      sessionId: 'sess-model',
      configOptions: [{ id: 'model_choice', category: 'model', currentValue: 'default' }],
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });

    await collect(runner.run(makeArgs({ model: 'claude-sonnet-4-6' })));

    const setCall = fake.received.find((m) => m.method === 'session/set_config_option');
    expect(setCall?.params).toEqual({
      sessionId: 'sess-model',
      configId: 'model_choice',
      value: 'claude-sonnet-4-6',
    });
  });

  it('emits a status notice and continues when the ACP agent rejects session/set_config_option', async () => {
    const fake = createFakeAcpAgent({
      sessionId: 'sess-no-model',
      configOptions: [{ id: 'model', category: 'model' }],
      onSetConfigOption: ({ id, respondError }) => {
        respondError(id, -32601, 'Method not found');
      },
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });

    const msgs = await collect(runner.run(makeArgs({ model: 'custom-model' })));

    expect(msgs.find((m) => m.type === 'result')?.subtype).toBe('success');
    const notice = busEvents.find((e) => e.type === 'status' && e.reason === 'acp-model-unsupported');
    expect(notice).toBeDefined();
    expect(notice?.data).toMatchObject({ sessionId: 'sess-no-model', model: 'custom-model' });
  });

  it('sends no model request when session/new omits configOptions, even if the agent ignores unknown methods', async () => {
    const fake = createFakeAcpAgent({
      sessionId: 'sess-no-cfg',
      // Agent silently drops session/set_config_option instead of replying.
      onSetConfigOption: () => {},
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn, startupTimeoutMs: 250 });

    const msgs = await collect(runner.run(makeArgs({ model: 'claude-sonnet-4-6' })));

    expect(fake.received.some((m) => m.method === 'session/set_config_option')).toBe(false);
    expect(msgs.find((m) => m.type === 'result')?.subtype).toBe('success');
    const notice = busEvents.find((e) => e.type === 'status' && e.reason === 'acp-model-unsupported');
    expect(notice).toBeDefined();
  });

  it('times out a slow session/set_config_option without failing startup or losing prompt responses', async () => {
    const fake = createFakeAcpAgent({
      sessionId: 'sess-slow-model',
      configOptions: [{ id: 'model', category: 'model' }],
      // Agent never replies to session/set_config_option.
      onSetConfigOption: () => {},
    });
    const runner = new AcpAgentRunner({
      spawnFn: fake.spawnFn,
      startupTimeoutMs: 500,
      modelSelectTimeoutMs: 80,
    });

    const msgs = await collect(runner.run(makeArgs({ model: 'claude-sonnet-4-6' })));

    expect(fake.received.some((m) => m.method === 'session/set_config_option')).toBe(true);
    expect(msgs.find((m) => m.type === 'assistant')?.text).toContain('Hello ACP');
    expect(msgs.find((m) => m.type === 'result')?.subtype).toBe('success');
    const notice = busEvents.find((e) => e.type === 'status' && e.reason === 'acp-model-unsupported');
    expect(notice).toBeDefined();
  });

  it('flushes still-open tool calls with a cancelled tool_result when a turn is cancelled', async () => {
    const fake = createFakeAcpAgent({
      onPrompt: ({ id, sessionId, notify, respond }) => {
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'open-call-1',
            title: 'Bash: sleep 60',
            kind: 'execute',
            status: 'in_progress',
            rawInput: { command: 'sleep 60' },
          },
        });
        // Agent ends with cancelled without emitting a terminal tool_call_update.
        respond(id, { stopReason: 'cancelled' });
      },
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });

    const msgs = await collect(runner.run(makeArgs()));

    const toolUses = msgs.filter((m) => m.type === 'tool_use');
    const toolResults = msgs.filter((m) => m.type === 'tool_result');
    expect(toolUses.map((m) => m.tool_use_id)).toEqual(['open-call-1']);
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'open-call-1',
      is_error: true,
      text: 'cancelled',
    });
    const endActivity = busEvents.find(
      (e) => e.type === 'tool_activity' && e.data?.phase === 'end' && e.data?.call_id === 'open-call-1',
    );
    expect(endActivity).toBeDefined();
  });

  it('does not double-count tokens when both usage_update and session/prompt report usage', async () => {
    const fake = createFakeAcpAgent({
      onPrompt: ({ id, sessionId, notify, respond }) => {
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'usage_update',
            inputTokens: 100,
            outputTokens: 25,
            cost: { amount: 0.005, currency: 'USD' },
          },
        });
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        });
        respond(id, {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 100,
            outputTokens: 25,
            cost: { amount: 0.005, currency: 'USD' },
          },
        });
      },
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn });

    const msgs = await collect(runner.run(makeArgs()));
    expect(msgs.find((m) => m.type === 'result')).toMatchObject({
      input_tokens: 100,
      output_tokens: 25,
      cost_usd: 0.005,
    });
  });
});

describe('runtime "acp" registration, sessionRunArgs wiring & native runners preserved', () => {
  it('registers "acp" in runner-specs and resolves AcpAgentRunner', () => {
    const spec = runnerSpec('acp');
    expect(spec).toBeDefined();
    expect(spec?.id).toBe('acp');
    expect(spec?.streamsIncrementally).toBe(true);
    expect(spec?.toolActivityFidelity).toBe('full');
    expect(resolveRunner('acp')).toBeInstanceOf(AcpAgentRunner);
  });

  it('accepts runtime "acp" and adapter_config.command in OrgDefSchema and forwards them via sessionRunArgs', async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'acp-sess-'));
    const bus = new OrgBus('acp-team', 'run-1', dir);
    try {
      const def = OrgDefSchema.parse({
        name: 'acp-team',
        runtime: 'acp',
        roles: [
          {
            id: 'boss',
            runtime: 'acp',
            adapter_config: {
              command: ['gemini', '--experimental-acp'],
              model: 'gemini-2.5-pro',
            },
          },
        ],
      });
      const runner = new AcpAgentRunner();
      const args = sessionRunArgs(
        {
          org: def.name,
          role: def.roles[0],
          bus,
          policy: new PolicyEngine(def.roles[0].id, {}, dir, bus),
          mailbox: new Mailbox(),
          cwd: dir,
          def,
          deliver: () => undefined,
        },
        {
          runner,
          tools: [],
          streamOpts: undefined,
          gitEnforcement: { env: {} },
          model: 'gemini-2.5-pro',
          tier: undefined,
          effort: undefined,
          prov: { cfg: undefined, defaultModel: undefined },
          resume: undefined,
          authorityMask: undefined,
          abort: new AbortController(),
        },
      ) as AcpRunArgs;

      expect(args.acpCommand).toEqual(['gemini', '--experimental-acp']);
      expect(args.acpBus).toBe(bus);
      expect(args.acpRoleId).toBe('boss');
    } finally {
      await bus.seal();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps claude, codex, and vercel native', () => {
    expect(resolveRunner('claude')).toBeUndefined();
    expect(resolveRunner('codex')).toBeInstanceOf(CodexAgentRunner);
    expect(resolveRunner('vercel')).toBeInstanceOf(VercelAgentRunner);
  });
});
