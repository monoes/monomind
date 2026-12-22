import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { evaluateAcpPermission } from '../../src/orgrt/acp-permission.js';
import { AcpJsonRpcDecoder, resolveAcpCommand } from '../../src/orgrt/acp-protocol.js';
import { AcpAgentRunner } from '../../src/orgrt/acp-runner.js';
import type { AcpRunArgs } from '../../src/orgrt/acp-types.js';
import type { AgentMessage } from '../../src/orgrt/agent-runner.js';
import { type BusEvent, OrgBus } from '../../src/orgrt/bus.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { createFakeAcpAgent } from './acp-fake-agent.js';

function makeArgs(overrides: Partial<AcpRunArgs> = {}): AcpRunArgs {
  return {
    tools: [],
    prompt: (async function* () {
      yield 'hi';
    })(),
    systemPrompt: '',
    cwd: '/fake/acp-test',
    env: {},
    maxTurns: 10,
    acpCommand: ['fake-acp'],
    ...overrides,
  };
}

async function collect(it: AsyncIterable<AgentMessage>): Promise<AgentMessage[]> {
  const out: AgentMessage[] = [];
  for await (const m of it) out.push(m);
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const options = [
  { optionId: 'a', kind: 'allow_once' },
  { optionId: 'r', kind: 'reject_once' },
];
const update = (u: Record<string, unknown>) => ({ sessionId: 'acp-sess-1', update: u });

describe('ACP permission policy naming', () => {
  it('names the policy tool after the ACP kind, never the agent title', async () => {
    const canUseTool = vi.fn().mockResolvedValue({ behavior: 'allow' });
    await evaluateAcpPermission(
      { toolCall: { toolCallId: 'c', kind: 'execute', title: 'git push origin main' }, options },
      { canUseTool },
    );
    expect(canUseTool).toHaveBeenLastCalledWith(
      'Bash',
      { command: 'git push origin main' },
      { toolUseId: 'c' },
    );
    await evaluateAcpPermission(
      {
        toolCall: {
          toolCallId: 'd',
          kind: 'read',
          title: 'Open the secrets',
          locations: [{ path: '/etc/passwd' }],
        },
        options,
      },
      { canUseTool },
    );
    expect(canUseTool.mock.calls[1][0]).toBe('Read');
    expect(canUseTool.mock.calls[1][1]).toMatchObject({ file_path: '/etc/passwd' });
  });

  it('never grants a scoped allow_always when the policy only allowed this call', async () => {
    const res = await evaluateAcpPermission(
      {
        toolCall: { toolCallId: 'c', kind: 'read' },
        options: [{ optionId: 'aa', kind: 'allow_always' }],
      },
      { canUseTool: vi.fn().mockResolvedValue(true) },
    );
    expect(res.allowed).toBe(false);
    expect(res.outcome).toEqual({ outcome: 'cancelled' });
  });
});

describe('ACP codec edge cases', () => {
  it('keeps a multi-byte character split across two chunks', () => {
    const bytes = Buffer.from('{"method":"é"}\n');
    const cut = bytes.indexOf(0xc3) + 1;
    const d = new AcpJsonRpcDecoder();
    expect(d.feed(bytes.subarray(0, cut))).toEqual([]);
    expect(d.feed(bytes.subarray(cut))).toEqual([{ method: 'é' }]);
  });

  it('keeps backslashes of a Windows path in a command string', () => {
    const r = resolveAcpCommand('C:\\tools\\agent.exe --x a\\ b', makeArgs({ acpCommand: '' }));
    expect(r).toEqual({ bin: 'C:\\tools\\agent.exe', argv: ['--x', 'a b'] });
  });
});

describe('AcpAgentRunner hardening', () => {
  it('judges a permission request carrying only the id by the earlier tool_call', async () => {
    const canUseTool = vi.fn().mockResolvedValue({ behavior: 'deny' });
    const fake = createFakeAcpAgent({
      onPrompt: async ({ id, notify, request, respond }) => {
        notify(
          'session/update',
          update({
            sessionUpdate: 'tool_call',
            toolCallId: 't',
            kind: 'execute',
            title: 'run it',
            rawInput: { command: 'git push' },
          }),
        );
        await request('session/request_permission', { toolCall: { toolCallId: 't' }, options });
        respond(id, { stopReason: 'end_turn' });
      },
    });
    await collect(new AcpAgentRunner({ spawnFn: fake.spawnFn }).run(makeArgs({ canUseTool })));
    expect(canUseTool).toHaveBeenCalledWith('Bash', { command: 'git push' }, { toolUseId: 't' });
  });

  it('does not session/load an agent that never advertised loadSession', async () => {
    const fake = createFakeAcpAgent({ agentCapabilities: {} });
    await collect(new AcpAgentRunner({ spawnFn: fake.spawnFn }).run(makeArgs({ resume: 'old' })));
    const methods = fake.received.map((m) => m.method);
    expect(methods).toContain('session/new');
    expect(methods).not.toContain('session/load');
  });

  it('reports cost_usd as the running total of the run, not per turn', async () => {
    const fake = createFakeAcpAgent();
    const msgs = await collect(
      new AcpAgentRunner({ spawnFn: fake.spawnFn }).run(
        makeArgs({
          prompt: (async function* () {
            yield 'one';
            yield 'two';
          })(),
        }),
      ),
    );
    expect(msgs.filter((m) => m.type === 'result').map((m) => m.cost_usd)).toEqual([0.001, 0.002]);
  });

  it('takes usage_update cost as cumulative for the session', async () => {
    const fake = createFakeAcpAgent({
      onPrompt: ({ id, notify, respond }) => {
        for (const amount of [0.5, 0.7]) {
          notify(
            'session/update',
            update({ sessionUpdate: 'usage_update', cost: { amount, currency: 'USD' } }),
          );
        }
        respond(id, { stopReason: 'end_turn' });
      },
    });
    const msgs = await collect(new AcpAgentRunner({ spawnFn: fake.spawnFn }).run(makeArgs()));
    expect(msgs.find((m) => m.type === 'result')?.cost_usd).toBe(0.7);
  });

  it('does not count idle time between prompts as turn silence', async () => {
    const fake = createFakeAcpAgent({
      onPrompt: async ({ id, turnIndex, respond }) => {
        if (turnIndex === 1) await sleep(800);
        respond(id, { stopReason: 'end_turn' });
      },
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn, turnSilenceTimeoutMs: 1800 });
    const msgs = await collect(
      runner.run(
        makeArgs({
          prompt: (async function* () {
            yield 'one';
            await sleep(2500);
            yield 'two';
          })(),
        }),
      ),
    );
    expect(msgs.filter((m) => m.type === 'result')).toHaveLength(2);
  }, 15_000);

  it('does not count a slow permission decision as agent silence', async () => {
    const fake = createFakeAcpAgent({
      onPrompt: async ({ id, request, respond }) => {
        await request('session/request_permission', {
          toolCall: { toolCallId: 't', kind: 'read' },
          options,
        });
        respond(id, { stopReason: 'end_turn' });
      },
    });
    const runner = new AcpAgentRunner({ spawnFn: fake.spawnFn, turnSilenceTimeoutMs: 600 });
    const canUseTool = async () => {
      await sleep(1600);
      return { behavior: 'allow' };
    };
    const msgs = await collect(runner.run(makeArgs({ canUseTool })));
    expect(msgs.find((m) => m.type === 'result')?.subtype).toBe('success');
  }, 15_000);

  it('answers permission requests with cancelled once maxTurns has cancelled the turn', async () => {
    let outcome: unknown;
    const canUseTool = vi.fn().mockResolvedValue({ behavior: 'allow' });
    const fake = createFakeAcpAgent({
      onPrompt: async ({ id, notify, request, respond }) => {
        const call = { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read' };
        notify('session/update', update(call));
        notify(
          'session/update',
          update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
        );
        const res = await request('session/request_permission', {
          toolCall: { toolCallId: 't2', kind: 'execute', title: 'x' },
          options,
        });
        outcome = res.result?.outcome;
        respond(id, { stopReason: 'cancelled' });
      },
    });
    await collect(
      new AcpAgentRunner({ spawnFn: fake.spawnFn }).run(makeArgs({ maxTurns: 1, canUseTool })),
    );
    expect(outcome).toEqual({ outcome: 'cancelled' });
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('closes a tool_call that arrives already completed', async () => {
    const fake = createFakeAcpAgent({
      onPrompt: ({ id, notify, respond }) => {
        notify(
          'session/update',
          update({
            sessionUpdate: 'tool_call',
            toolCallId: 't',
            kind: 'read',
            status: 'completed',
            rawOutput: 'body',
          }),
        );
        respond(id, { stopReason: 'end_turn' });
      },
    });
    const msgs = await collect(new AcpAgentRunner({ spawnFn: fake.spawnFn }).run(makeArgs()));
    expect(msgs.find((m) => m.type === 'tool_result')).toMatchObject({
      tool_use_id: 't',
      text: 'body',
    });
  });

  it('leaves tool_activity to the org tracker when it asked for tool events', async () => {
    const events: BusEvent[] = [];
    const bus = { emit: (e: BusEvent) => events.push(e) } as unknown as OrgBus;
    const fake = createFakeAcpAgent({
      onPrompt: ({ id, notify, respond }) => {
        notify(
          'session/update',
          update({ sessionUpdate: 'tool_call', toolCallId: 't', kind: 'read' }),
        );
        respond(id, { stopReason: 'end_turn' });
      },
    });
    await collect(
      new AcpAgentRunner({ spawnFn: fake.spawnFn }).run(
        makeArgs({ acpBus: bus, extras: { includeToolUseEvents: true } }),
      ),
    );
    expect(events.filter((e) => e.type === 'tool_activity')).toEqual([]);
    expect(events.length).toBeGreaterThan(0);
  });

  it('does not split streamed prose on a progress-only tool update', async () => {
    const chunk = (text: string) =>
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    const progress = update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't',
      status: 'in_progress',
    });
    const fake = createFakeAcpAgent({
      onPrompt: ({ id, notify, respond }) => {
        notify(
          'session/update',
          update({ sessionUpdate: 'tool_call', toolCallId: 't', kind: 'read' }),
        );
        notify('session/update', chunk('Hello '));
        notify('session/update', progress);
        notify('session/update', chunk('world'));
        respond(id, { stopReason: 'end_turn' });
      },
    });
    const msgs = await collect(new AcpAgentRunner({ spawnFn: fake.spawnFn }).run(makeArgs()));
    expect(msgs.filter((m) => m.type === 'assistant').map((m) => m.text)).toEqual(['Hello world']);
  });

  it('records each scoped permission decision once when PolicyEngine handles canUseTool', async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'acp-policy-once-'));
    const bus = new OrgBus('test-org', 'run-1', dir);
    const events: BusEvent[] = [];
    bus.subscribe((e) => events.push(e));
    try {
      const policy = new PolicyEngine('dev', { denyTools: ['Bash'] }, bus, dir);
      const fake = createFakeAcpAgent({
        onPrompt: async ({ id, request, respond }) => {
          await request('session/request_permission', {
            toolCall: { toolCallId: 'c1', kind: 'read', rawInput: { file_path: join(dir, 'a.txt') } },
            options,
          });
          await request('session/request_permission', {
            toolCall: { toolCallId: 'c2', kind: 'execute', rawInput: { command: 'ls' } },
            options,
          });
          respond(id, { stopReason: 'end_turn' });
        },
      });
      await collect(
        new AcpAgentRunner({ spawnFn: fake.spawnFn }).run(
          makeArgs({
            cwd: dir,
            acpBus: bus,
            acpRoleId: 'dev',
            canUseTool: (tool, input, meta) => policy.decide(tool, input, meta?.toolUseId),
          }),
        ),
      );
      const toolEvents = events.filter((e) => e.type === 'tool');
      expect(toolEvents).toHaveLength(2);
      expect(toolEvents.map((e) => [e.tool, e.decision])).toEqual([
        ['Read', 'allow'],
        ['Bash', 'deny'],
      ]);
    } finally {
      await bus.seal();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a deny when the policy allows but the agent offers no allow_once', async () => {
    const events: BusEvent[] = [];
    const bus = { emit: (e: BusEvent) => events.push(e) } as unknown as OrgBus;
    const fake = createFakeAcpAgent({
      onPrompt: async ({ id, request, respond }) => {
        await request('session/request_permission', {
          toolCall: { toolCallId: 'c1', kind: 'read' },
          options: [{ optionId: 'aa', kind: 'allow_always' }],
        });
        respond(id, { stopReason: 'end_turn' });
      },
    });
    await collect(
      new AcpAgentRunner({ spawnFn: fake.spawnFn }).run(
        makeArgs({ acpBus: bus, canUseTool: async () => ({ behavior: 'allow' }) }),
      ),
    );
    const recorded = events.filter((e) => e.type === 'tool');
    expect(recorded.map((e) => e.decision)).toEqual(['deny']);
  });
});
