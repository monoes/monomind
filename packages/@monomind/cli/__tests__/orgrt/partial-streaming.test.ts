/**
 * `agent exec` partial text on qwen, grok, copilot and crush: with
 * extras.includePartialMessages the runner asks the CLI to stream and yields
 * the text as it arrives, once; without it, argv and messages are unchanged.
 * Event shapes captured from qwen 0.30.3, grok 1.0.112, copilot 1.0.128 and
 * crush 1.0.0 talking to a local mock model.
 */
import * as cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { CopilotAgentRunner } from '../../src/orgrt/copilot-runner.js';
import { CrushAgentRunner } from '../../src/orgrt/crush-runner.js';
import { GrokAgentRunner } from '../../src/orgrt/grok-runner.js';
import { QwenAgentRunner } from '../../src/orgrt/qwen-runner.js';
import { runnerSpec } from '../../src/orgrt/runner-registry.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

function mockChild(chunks: Buffer[]): cp.ChildProcess {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.stdout[Symbol.asyncIterator] = async function* () {
    yield* chunks;
    setTimeout(() => child.emit('close', 0), 0);
  };
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  child.exitCode = 0;
  return child as cp.ChildProcess;
}

const lines = (events: object[]): Buffer[] => events.map((e) => Buffer.from(`${JSON.stringify(e)}\n`));

// A reply whose second half is a tool_call fence, split across deltas: the
// fence must never reach the caller.
const PIECES = ['Hello', ' world', '.\n``', '`tool_', 'call\n{"x"'];
const WHOLE = 'Hello world.';

const stream = (event: object) => ({ type: 'stream_event', event });
const claudeShaped = lines([
  stream({ type: 'message_start', message: {} }),
  ...PIECES.slice(0, 2).map((text) =>
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
  ),
  { ...stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'sub-agent' } }), parent_tool_use_id: 'a1' },
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '.' } }),
  { type: 'assistant', message: { content: [{ type: 'text', text: WHOLE }] } },
  stream({ type: 'message_stop' }),
  { type: 'result', subtype: 'success', session_id: 's1' },
]);

const copilot = lines([
  { type: 'assistant.message_start', data: { messageId: 'm' } },
  ...['Hello', ' world', '.'].map((deltaContent) => ({
    type: 'assistant.message_delta',
    data: { messageId: 'm', deltaContent },
  })),
  { type: 'assistant.message', data: { messageId: 'm', content: WHOLE } },
  { type: 'result', sessionId: 's1' },
]);

const crush = ['Hello', ' world', '.\n', 'Bye é', '\n'].map((s) => Buffer.from(s));

async function run(runner: AgentRunner, partials: boolean) {
  const args: AgentRunArgs = {
    tools: [],
    prompt: (async function* () {
      yield 'go';
    })(),
    systemPrompt: 'sys',
    cwd: '/w',
    env: {},
    maxTurns: 5,
    ...(partials ? { extras: { includePartialMessages: true } } : {}),
  };
  const texts: string[] = [];
  for await (const m of runner.run(args)) if (m.type === 'assistant') texts.push(m.text ?? '');
  return { texts, argv: (vi.mocked(cp.spawn).mock.calls[0][1] as string[]).join(' ') };
}

describe.each([
  ['qwen', () => new QwenAgentRunner('/bin/qwen'), claudeShaped, '--include-partial-messages'],
  ['grok', () => new GrokAgentRunner('/bin/grok'), claudeShaped, '--include-partial-messages'],
  ['copilot', () => new CopilotAgentRunner('/bin/copilot'), copilot, '--stream on'],
] as const)('%s partial text', (id, make, output, flag) => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cp.spawn).mockReturnValue(mockChild(output));
  });

  it('asks for deltas and yields each one, without repeating the whole message', async () => {
    const { texts, argv } = await run(make(), true);
    expect(argv).toContain(flag);
    expect(texts).toEqual(['Hello', ' world', '.']);
    expect(runnerSpec(id)?.streamsIncrementally).toBe(true);
  });

  it('org runs keep the old argv and one message', async () => {
    const { texts, argv } = await run(make(), false);
    expect(argv).not.toContain(flag);
    expect(texts).toEqual([WHOLE]);
  });
});

describe('fence split across deltas', () => {
  it('never shows the tool_call fence (copilot)', async () => {
    vi.clearAllMocks();
    vi.mocked(cp.spawn).mockReturnValue(
      mockChild(
        lines(
          PIECES.map((deltaContent) => ({ type: 'assistant.message_delta', data: { deltaContent } })),
        ),
      ),
    );
    const { texts } = await run(new CopilotAgentRunner('/bin/copilot'), true);
    expect(texts.join('')).toBe(WHOLE);
  });
});

describe('crush partial text', () => {
  beforeEach(() => vi.clearAllMocks());

  it('passes stdout on as it arrives, newlines and split characters intact', async () => {
    const bytes = Buffer.concat(crush);
    const cut = bytes.indexOf(0xc3) + 1; // inside the two-byte é
    vi.mocked(cp.spawn).mockReturnValue(
      mockChild([crush[0], crush[1], bytes.subarray(crush[0].length + crush[1].length, cut), bytes.subarray(cut)]),
    );
    const { texts } = await run(new CrushAgentRunner('/bin/crush'), true);
    expect(texts.length).toBeGreaterThan(2);
    expect(texts.join('')).toBe('Hello world.\nBye é');
    expect(runnerSpec('crush')?.streamsIncrementally).toBe(true);
  });

  it('keeps a trailing backtick pair that never became a fence', async () => {
    vi.mocked(cp.spawn).mockReturnValue(mockChild([Buffer.from('Use ``')]));
    const { texts } = await run(new CrushAgentRunner('/bin/crush'), true);
    expect(texts.join('')).toBe('Use ``');
  });

  it('org runs still get one message per line', async () => {
    vi.mocked(cp.spawn).mockReturnValue(mockChild(crush));
    const { texts } = await run(new CrushAgentRunner('/bin/crush'), false);
    expect(texts).toEqual(['Hello world.', 'Bye é']);
  });
});
