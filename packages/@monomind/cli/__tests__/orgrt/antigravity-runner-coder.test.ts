/**
 * Coder mode on antigravity: agy's own tool steps become matched
 * tool_use/tool_result pairs, `--effort` maps onto `agy --effort`, and
 * `--access full` spawns agy as a process-group leader. The fixture lines are
 * a live `agy -p ... --output-format stream-json` capture (2026-09-29).
 */
import * as cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, AgentRunArgs } from '../../src/orgrt/agent-runner.js';
import { AntigravityAgentRunner } from '../../src/orgrt/antigravity-runner.js';
import { ToolActivityTracker } from '../../src/orgrt/tool-activity.js';
import {
  callerFence,
  expectAllCallsBeforeResults,
  expectCallerRoundTrip,
  rosterResult,
  runFullAccessToolTurn,
} from '../../src/__tests__/caller-tool-turn.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

function mockChild(lines: string[]): cp.ChildProcess & { getStdinData: () => string } {
  const child = new EventEmitter() as any;
  const stdin = new EventEmitter() as any;
  let stdinData = '';
  stdin.write = vi.fn((chunk: string | Buffer) => {
    stdinData += chunk.toString();
    return true;
  });
  stdin.end = vi.fn((chunk?: string | Buffer) => {
    if (chunk !== undefined) stdinData += chunk.toString();
  });
  child.stdin = stdin;
  child.getStdinData = () => stdinData;
  child.stdout = new EventEmitter();
  child.stdout[Symbol.asyncIterator] = async function* () {
    for (const line of lines) yield Buffer.from(`${line}\n`);
  };
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  child.pid = undefined;
  child.exitCode = 0;
  setTimeout(() => child.emit('close', 0), 5);
  return child as cp.ChildProcess & { getStdinData: () => string };
}

const CID = 'c0ec97ea-ed0b-4b68-be12-f4a1e4d7f24d';
const step = (s: Record<string, unknown>) =>
  JSON.stringify({ event: 'step_update', step_update: { conversation_id: CID, ...s } });
const LIVE = [
  JSON.stringify({ event: 'init', conversation_id: CID, init: { cwd: '/w', tools: [] } }),
  step({
    step_index: 2,
    state: 'ACTIVE',
    step_type: 'tool',
    tool_name: 'run_command',
    tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' } },
  }),
  step({
    step_index: 2,
    state: 'DONE',
    step_type: 'tool',
    tool_name: 'run_command',
    duration_seconds: 0.019,
    tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' }, output: 'a.txt\r\n' },
  }),
  step({
    step_index: 6,
    state: 'DONE',
    step_type: 'tool',
    tool_name: 'write_to_file',
    tool_info: { name: 'write_to_file', parameters: { TargetFile: '/w/b.txt' } },
  }),
  step({ step_index: 7, state: 'DONE', step_type: 'agent_response', text_delta: 'done' }),
  JSON.stringify({
    event: 'result',
    result: { conversation_id: CID, status: 'SUCCESS', usage: { input_tokens: 5, output_tokens: 2 } },
  }),
];

function args(extra: Partial<AgentRunArgs> = {}): AgentRunArgs {
  return {
    tools: [],
    prompt: (async function* () {
      yield 'go';
    })(),
    systemPrompt: 'sys',
    cwd: '/w',
    env: {},
    maxTurns: 5,
    ...extra,
  };
}

async function collect(extra: Partial<AgentRunArgs> = {}): Promise<AgentMessage[]> {
  const out: AgentMessage[] = [];
  for await (const m of new AntigravityAgentRunner('/bin/agy').run(args(extra))) out.push(m);
  return out;
}

describe('AntigravityAgentRunner coder mode', () => {
  beforeEach(() => vi.clearAllMocks());

  it('pairs an ACTIVE tool step with its DONE step by step_index, with canonical input and output', async () => {
    vi.mocked(cp.spawn).mockReturnValue(mockChild(LIVE));
    const msgs = await collect();
    const tools = msgs.filter((m) => m.type === 'tool_use' && m.tool_use_id);
    const results = msgs.filter((m) => m.type === 'tool_result');
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ tool: 'run_command', input: { command: 'ls' }, kind: 'shell', session_id: CID });
    expect(results[0]).toMatchObject({ tool_use_id: tools[0].tool_use_id, tool: 'run_command', text: 'a.txt\r\n', is_error: false });
    // A DONE step with no ACTIVE step before it still yields start then end.
    expect(tools[1]).toMatchObject({ tool: 'write_to_file', input: { file_path: '/w/b.txt' }, kind: 'write' });
    expect(results[1]).toMatchObject({ tool_use_id: tools[1].tool_use_id });
    expect(msgs.at(-1)).toMatchObject({ type: 'result', session_id: CID });
  });

  it('the spawn-time liveness ping never becomes a tool_activity event — only real steps do', async () => {
    vi.mocked(cp.spawn).mockReturnValue(mockChild(LIVE));
    const events: Record<string, unknown>[] = [];
    const tracker = new ToolActivityTracker((ev) => events.push(ev), 'full');
    for (const m of await collect()) tracker.onMessage(m);
    expect(events.map((e) => [e.phase, e.name])).toEqual([
      ['start', 'run_command'],
      ['end', 'run_command'],
      ['start', 'write_to_file'],
      ['end', 'write_to_file'],
    ]);
  });

  it('maps --effort onto agy --effort (xhigh rounds down, off → low) and omits it when unset', async () => {
    const argvFor = async (effort?: AgentRunArgs['effort']) => {
      vi.mocked(cp.spawn).mockReturnValue(mockChild(LIVE));
      await collect(effort ? { effort } : {});
      return vi.mocked(cp.spawn).mock.calls.at(-1)?.[1] as string[];
    };
    const high = await argvFor('xhigh');
    expect(high[high.indexOf('--effort') + 1]).toBe('high');
    const off = await argvFor('off');
    expect(off[off.indexOf('--effort') + 1]).toBe('low');
    expect(await argvFor()).not.toContain('--effort');
  });

  it('full access: skip-permissions flag and a process-group (detached) spawn', async () => {
    vi.mocked(cp.spawn).mockReturnValue(mockChild(LIVE));
    await collect({ access: 'full' });
    const [, argv, opts] = vi.mocked(cp.spawn).mock.calls[0] as [string, string[], cp.SpawnOptions];
    expect(argv).toContain('--dangerously-skip-permissions');
    expect(opts.detached).toBe(process.platform !== 'win32');
  });

  it('#482 --sandbox restricted drops the skip flag in any access mode; full keeps the default argv', async () => {
    const argvFor = async (extra: Partial<AgentRunArgs>) => {
      vi.mocked(cp.spawn).mockReturnValue(mockChild(LIVE));
      await collect(extra);
      return vi.mocked(cp.spawn).mock.calls.at(-1)?.[1] as string[];
    };
    const restrictedArgv = await argvFor({ sandbox: 'restricted' });
    expect(restrictedArgv).not.toContain('--dangerously-skip-permissions');
    expect(restrictedArgv).not.toContain('--disable-slash-commands');
    expect((vi.mocked(cp.spawn).mock.calls.at(-1)?.[2] as cp.SpawnOptions).cwd).toBe('/w');
    expect(await argvFor({ access: 'full', sandbox: 'restricted' })).not.toContain(
      '--dangerously-skip-permissions',
    );
    expect(await argvFor({ sandbox: 'full' })).toEqual(await argvFor({}));
  });

  it.each([
    { label: 'sandbox: read-only', extra: { sandbox: 'read-only' as const } },
    { label: 'access: read', extra: { access: 'read' as const } },
  ])(
    'monoes/mono-agent-src#1964 confined mode ($label): isolated cwd with deny-all PreToolUse hook, --disable-slash-commands, no skip flag, cleaned up after turn',
    async ({ extra }) => {
      let seenCwd: string | undefined;
      let seenHooksRaw: string | undefined;
      vi.mocked(cp.spawn).mockImplementation((_cmd, _argv, opts) => {
        const cwd = String((opts as cp.SpawnOptions)?.cwd ?? '');
        seenCwd = cwd;
        seenHooksRaw = readFileSync(join(cwd, '.agents', 'hooks.json'), 'utf8');
        return mockChild(LIVE);
      });

      await collect(extra);

      const [, argv] = vi.mocked(cp.spawn).mock.calls[0] as [string, string[], cp.SpawnOptions];
      expect(argv).not.toContain('--dangerously-skip-permissions');
      expect(argv).toContain('--disable-slash-commands');

      expect(seenCwd).toBeDefined();
      expect(seenCwd).not.toBe('/w');
      expect(seenCwd?.startsWith(tmpdir())).toBe(true);
      const hooks = JSON.parse(seenHooksRaw ?? '{}');
      const preToolUse = hooks['monomind-deny-all']?.PreToolUse;
      expect(preToolUse).toHaveLength(1);
      expect(preToolUse[0].matcher).toBe('*');
      expect(preToolUse[0].hooks[0].type).toBe('command');
      expect(preToolUse[0].hooks[0].command).toContain("decision:'deny'");
      expect(preToolUse[0].hooks[0].command).toContain(JSON.stringify(process.execPath));

      // Isolated temp dir is removed once the turn completes.
      expect(existsSync(seenCwd!)).toBe(false);
    },
  );

  it('monoes/mono-agent-src#1964 confined mode cleans up isolated temp dir even when agy fails', async () => {
    let seenCwd: string | undefined;
    vi.mocked(cp.spawn).mockImplementation((_cmd, _argv, opts) => {
      seenCwd = String((opts as cp.SpawnOptions)?.cwd ?? '');
      expect(existsSync(join(seenCwd, '.agents', 'hooks.json'))).toBe(true);
      const errChild = mockChild([
        JSON.stringify({
          event: 'result',
          result: { conversation_id: CID, status: 'ERROR', error: 'boom' },
        }),
      ]);
      return errChild;
    });

    await expect(collect({ sandbox: 'read-only' })).rejects.toThrow(/boom/);
    expect(seenCwd).toBeDefined();
    expect(existsSync(seenCwd!)).toBe(false);
  });
});

// One agy invocation whose single agent_response step says `text`.
const agyTurn = (text: string) => [
  JSON.stringify({ event: 'init', conversation_id: CID, init: { cwd: '/w', tools: [] } }),
  step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: text }),
  JSON.stringify({ event: 'result', result: { conversation_id: CID, status: 'SUCCESS' } }),
];

describe('#389 antigravity: full access + stdio caller tools', () => {
  beforeEach(() => vi.clearAllMocks());

  const promptAt = (i: number) => {
    const child = vi.mocked(cp.spawn).mock.results[i]?.value as { getStdinData: () => string };
    return JSON.parse(child.getStdinData().trim()).message.content as string;
  };

  it('a full-access turn calls a stdio tool and gets the result back', async () => {
    vi.mocked(cp.spawn)
      .mockReturnValueOnce(mockChild(agyTurn(`Checking.\n${callerFence('core')}`)))
      .mockReturnValueOnce(mockChild(agyTurn('done')));
    const turn = await runFullAccessToolTurn('antigravity', new AntigravityAgentRunner('/bin/agy'));
    expectCallerRoundTrip(turn, ['core']);
    const calls = vi.mocked(cp.spawn).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][1]).toContain('--dangerously-skip-permissions');
    expect((calls[0][2] as cp.SpawnOptions).detached).toBe(process.platform !== 'win32');
    // Tool protocol in the first prompt, the caller's answer in the resumed one.
    expect(promptAt(0)).toContain('org_roster');
    expect(promptAt(1)).toContain(rosterResult('core'));
    expect(calls[1][1]).toEqual(expect.arrayContaining(['--conversation', CID]));
  });

  it('two parallel caller calls: both tool_call frames before either tool_result', async () => {
    vi.mocked(cp.spawn)
      .mockReturnValueOnce(mockChild(agyTurn(`${callerFence('core')}\n${callerFence('qa')}`)))
      .mockReturnValueOnce(mockChild(agyTurn('done')));
    const turn = await runFullAccessToolTurn('antigravity', new AntigravityAgentRunner('/bin/agy'), {
      expectCalls: 2,
    });
    expectCallerRoundTrip(turn, ['core', 'qa']);
    expectAllCallsBeforeResults(turn, 2);
    expect(promptAt(1)).toContain(rosterResult('core'));
    expect(promptAt(1)).toContain(rosterResult('qa'));
  });
});
