/**
 * The vercel runtime as a working harness: built-in tools checked by the real
 * policy engine, full history with tool calls and results, compaction, tool
 * events and cost. Runs the REAL `ai` streamText loop against the SDK's own
 * mock model (ai/test) — only the vendor package is replaced — so what the
 * SDK does with tool calls, execute() and per-step messages is not assumed.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  model: undefined as unknown,
  opts: undefined as Record<string, unknown> | undefined,
  chat: false,
}));
vi.mock('@ai-sdk/openai', () => ({
  createOpenAI: (opts: Record<string, unknown>) => {
    h.opts = opts;
    const provider = (_id: string) => h.model;
    provider.chat = (_id: string) => {
      h.chat = true;
      return h.model;
    };
    return provider;
  },
}));

import type { AgentMessage } from '../orgrt/agent-runner.js';
import type { OrgBus } from '../orgrt/bus.js';
import { describeOrgAuthority, unconfinedRoles } from '../orgrt/org-sign-review.js';
import { PolicyEngine } from '../orgrt/policy.js';
import { buildBuiltinTools, isToollessInProcess } from '../orgrt/vercel-builtin-tools.js';
import {
  compactHistory,
  compactionCut,
  StepRecorder,
  type VercelMessage,
} from '../orgrt/vercel-history.js';
import { VercelAgentRunner, type VercelRunnerArgs } from '../orgrt/vercel-runner.js';

const usage = (input = 100) => ({
  inputTokens: { total: input, noCache: input - 20, cacheRead: 20, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
});
// The SDK's mock takes LanguageModelV4 stream parts, typed loosely here.
const stream = (parts: unknown[]): any => ({
  stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts]),
});
const toolStep = (id: string, toolName: string, input: unknown, tokens = 100) =>
  stream([
    { type: 'tool-call', toolCallId: id, toolName, input: JSON.stringify(input) },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
      usage: usage(tokens),
    },
  ]);
const textStep = (text: string, input = 100) =>
  stream([
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: usage(input) },
  ]);

let dir: string;
let events: Array<Record<string, unknown>>;
let bus: OrgBus;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vercel-harness-'));
  events = [];
  bus = { emit: (e: Record<string, unknown>) => events.push(e) } as unknown as OrgBus;
  h.opts = undefined;
  h.chat = false;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function policyGate(policy: PolicyEngine): VercelRunnerArgs['canUseTool'] {
  return (name, input, meta) => policy.decide(name, input, meta?.toolUseId);
}

async function run(
  prompts: string[],
  extra: Partial<VercelRunnerArgs> = {},
): Promise<{ msgs: AgentMessage[]; err?: unknown }> {
  const msgs: AgentMessage[] = [];
  try {
    for await (const m of new VercelAgentRunner().run({
      tools: [],
      prompt: (async function* () {
        yield* prompts;
      })(),
      systemPrompt: 'sys',
      cwd: dir,
      env: { MONOMIND_ORG_DIR: dir, MONOMIND_ROLE_ID: 'dev', OPENAI_API_KEY: 'k' },
      maxTurns: 10,
      vendor: 'openai',
      model: 'gpt-4o',
      ...extra,
    } as VercelRunnerArgs)) {
      msgs.push(m);
    }
  } catch (err) {
    return { msgs, err };
  }
  return { msgs };
}

const savedSession = (): VercelMessage[] => {
  const files = readdirSync(join(dir, 'sessions'));
  expect(files).toHaveLength(1);
  return JSON.parse(readFileSync(join(dir, 'sessions', files[0]), 'utf8'));
};

describe('built-in tools through the real streamText loop and PolicyEngine', () => {
  it('runs an allowed Write, reports matching tool_use/tool_result, and saves the tool parts', async () => {
    const model = new MockLanguageModelV4({
      doStream: [
        toolStep('c1', 'Write', { file_path: 'out/a.txt', content: 'hello' }),
        textStep('done'),
      ],
    });
    h.model = model;
    const policy = new PolicyEngine('dev', { fileWrite: ['out/**'] }, bus, dir);
    const { msgs, err } = await run(['write it'], {
      builtinTools: true,
      canUseTool: policyGate(policy),
    });
    expect(err).toBeUndefined();
    expect(readFileSync(join(dir, 'out/a.txt'), 'utf8')).toBe('hello');
    const use = msgs.find((m) => m.type === 'tool_use');
    const result = msgs.find((m) => m.type === 'tool_result');
    expect(use).toMatchObject({
      tool_use_id: 'c1',
      tool: 'Write',
      input: { file_path: 'out/a.txt' },
    });
    expect(result).toMatchObject({ tool_use_id: 'c1', tool: 'Write', is_error: false });
    expect(typeof result?.duration_ms).toBe('number');
    // The policy's own invocation event carries the same id (call_id).
    expect(events.find((e) => e.type === 'tool')).toMatchObject({
      tool: 'Write',
      decision: 'allow',
      data: { call_id: 'c1' },
    });
    const saved = savedSession();
    expect(saved.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(JSON.stringify(saved[1].content)).toContain('"tool-call"');
    expect(JSON.stringify(saved[2].content)).toContain('"tool-result"');
  });

  it('never touches disk for a Write the policy denies, and marks the result denied', async () => {
    h.model = new MockLanguageModelV4({
      doStream: [
        toolStep('c9', 'Write', { file_path: 'secret.txt', content: 'x' }),
        textStep('ok'),
      ],
    });
    const policy = new PolicyEngine('dev', { fileWrite: ['out/**'] }, bus, dir);
    const { msgs } = await run(['go'], { builtinTools: true, canUseTool: policyGate(policy) });
    expect(existsSync(join(dir, 'secret.txt'))).toBe(false);
    expect(msgs.find((m) => m.type === 'tool_result')).toMatchObject({
      tool_use_id: 'c9',
      is_error: true,
      denied: true,
    });
    expect(events.find((e) => e.type === 'tool')).toMatchObject({ decision: 'deny' });
  });

  it('runs the input the policy returns (updatedInput), not the original', async () => {
    h.model = new MockLanguageModelV4({
      doStream: [toolStep('c2', 'Write', { file_path: 'a.txt', content: 'model' }), textStep('ok')],
    });
    await run(['go'], {
      builtinTools: true,
      canUseTool: async (_n, input) => ({
        behavior: 'allow',
        updatedInput: { ...input, content: 'policy' },
      }),
    });
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('policy');
  });

  it('offers no built-in tool to a role without builtin_tools', async () => {
    const model = new MockLanguageModelV4({ doStream: [textStep('hi')] });
    h.model = model;
    await run(['go']);
    expect(Object.keys(model.doStreamCalls[0].tools ?? {})).toEqual([]);
    expect(isToollessInProcess('vercel', {})).toBe(true);
    expect(isToollessInProcess('vercel', { builtin_tools: true })).toBe(false);
    expect(isToollessInProcess('codex', {})).toBe(false);
  });

  it('holds a vercel role with builtin_tools to the same confinement check as a subprocess runtime', () => {
    const noMask = {
      sdkSandbox: { available: false },
      mask: { available: false, reason: 'no bwrap' },
    };
    const roles = (r: Record<string, unknown>) =>
      unconfinedRoles({ roles: [{ id: 'dev', runtime: 'vercel', ...r }] }, noMask);
    expect(roles({})).toEqual([]);
    expect(roles({ builtin_tools: true }).map((r) => r.id)).toEqual(['dev']);
    // The operator sees it when signing.
    expect(
      describeOrgAuthority({ roles: [{ id: 'dev', runtime: 'vercel', builtin_tools: true }] }).join(
        '\n',
      ),
    ).toContain('builtin_tools: true');
  });

  it('checks the absolute path, resolved against the session cwd, before the tool runs', async () => {
    h.model = new MockLanguageModelV4({
      doStream: [toolStep('c3', 'Write', { file_path: 'rel/b.txt', content: 'x' }), textStep('ok')],
    });
    const seen: unknown[] = [];
    await run(['go'], {
      builtinTools: true,
      canUseTool: async (_n, input) => {
        seen.push(input.file_path);
        return { behavior: 'allow' };
      },
    });
    expect(seen).toEqual([join(dir, 'rel/b.txt')]);
    expect(readFileSync(join(dir, 'rel/b.txt'), 'utf8')).toBe('x');
  });

  it('clips a huge tool result before it reaches the model or the history', async () => {
    h.model = new MockLanguageModelV4({ doStream: [toolStep('c4', 'Big', {}), textStep('ok')] });
    const big = {
      name: 'Big',
      description: 'b',
      schema: {},
      handler: async () => ({ text: 'y'.repeat(300_000) }),
    };
    const { msgs } = await run(['go'], { tools: [big] as any });
    const text = String(msgs.find((m) => m.type === 'tool_result')?.text);
    expect(text.length).toBeLessThan(101_000);
    expect(text).toContain('characters omitted');
  });

  it('saves the history after each step, so a long turn killed midway keeps its tool record', async () => {
    let snapshot: VercelMessage[] = [];
    let call = 0;
    h.model = new MockLanguageModelV4({
      doStream: async () => {
        call++;
        // The SDK may start the next step before the runner has handled the
        // last one's finish: wait for the step's save, then take it.
        for (let i = 0; call === 2 && i < 100 && !snapshot.length; i++) {
          await new Promise((r) => setTimeout(r, 10));
          if (existsSync(join(dir, 'sessions'))) snapshot = savedSession();
        }
        return call === 1
          ? toolStep('c5', 'Write', { file_path: 'f.txt', content: 'v' })
          : textStep('ok');
      },
    });
    await run(['go'], { builtinTools: true });
    expect(snapshot.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
  });
});

describe('history', () => {
  it('replays the tool calls and results of earlier turns on resume', async () => {
    h.model = new MockLanguageModelV4({
      doStream: [toolStep('c1', 'Write', { file_path: 'f.txt', content: 'v1' }), textStep('first')],
    });
    const first = await run(['one'], { builtinTools: true });
    const sid = first.msgs.find((m) => m.type === 'result')?.session_id;
    const model = new MockLanguageModelV4({ doStream: [textStep('second')] });
    h.model = model;
    await run(['two'], { builtinTools: true, resume: sid });
    const prompt = model.doStreamCalls[0].prompt as Array<{ role: string }>;
    expect(prompt.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
  });

  it('compacts through a model summary when a turn nears the context window', async () => {
    const model = new MockLanguageModelV4({
      doStream: [textStep('a', 900), textStep('b', 100)],
      doGenerate: {
        content: [{ type: 'text', text: 'SUMMARY: wrote f.txt' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: usage(50),
        warnings: [],
      } as any,
    });
    h.model = model;
    const { msgs } = await run([`one ${'x'.repeat(400)}`, 'two'], { contextWindow: 1000 });
    expect(model.doGenerateCalls).toHaveLength(1);
    const saved = savedSession();
    expect(saved[0].role).toBe('user');
    expect(String(saved[0].content)).toContain('SUMMARY: wrote f.txt');
    expect(String(saved[0].content)).toContain('two');
    // The summary's tokens are counted in the turn that needed it.
    const results = msgs.filter((m) => m.type === 'result');
    expect(results[1].input_tokens).toBe(80 + 30);
  });

  it('prunes older tool outputs inside one long turn once a step nears the window', async () => {
    const steps = [1, 2, 3, 4, 5].map((n) =>
      toolStep(`p${n}`, 'Write', { file_path: `f${n}.txt`, content: 'v' }),
    );
    steps.push(toolStep('p6', 'Write', { file_path: 'f6.txt', content: 'v' }, 900));
    const model = new MockLanguageModelV4({ doStream: [...steps, textStep('done')] });
    h.model = model;
    await run(['go'], { builtinTools: true, contextWindow: 1000 });
    const before = JSON.stringify(model.doStreamCalls[5].prompt);
    const last = model.doStreamCalls[6].prompt as Array<{ role: string; content: any[] }>;
    const output = (id: string) =>
      JSON.stringify(
        last.find((m) => m.role === 'tool' && m.content[0]?.toolCallId === id)?.content,
      );
    expect(before).not.toContain('output removed by the runtime');
    expect(output('p1')).toContain('output removed by the runtime');
    expect(output('p2')).toContain('output removed by the runtime');
    expect(output('p3')).not.toContain('output removed by the runtime');
    expect(output('p6')).toContain('wrote 1 characters');
  });

  it('cuts only at a user message, so a tool call keeps its result', () => {
    const m: VercelMessage[] = [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'a' }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'a' }] },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'x'.repeat(4000) },
    ];
    expect(compactionCut(m, 10)).toBe(3);
    expect(compactionCut([m[0], m[1], m[2]], 1)).toBe(-1);
  });

  it('drops the older part with a note when the summary call fails', async () => {
    const m: VercelMessage[] = [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'old' },
      { role: 'user', content: 'u2' },
    ];
    const r = await compactHistory(m, 100, async () => {
      throw new Error('503');
    });
    expect(r.removed).toBe(2);
    expect(r.summarized).toBe(false);
    expect(String(r.messages[0].content)).toMatch(/dropped .*\(503\)[\s\S]*u2/);
  });

  it('records only answered tool calls from a turn that failed part-way', () => {
    const r = new StepRecorder();
    r.observe({ type: 'tool-call', toolCallId: 'a', toolName: 'Bash', input: {} });
    r.observe({ type: 'tool-result', toolCallId: 'a', toolName: 'Bash', output: 'ok' });
    r.observe({ type: 'finish-step' });
    r.observe({ type: 'tool-call', toolCallId: 'b', toolName: 'Bash', input: {} });
    const out = r.messages();
    expect(out.map((m) => m.role)).toEqual(['assistant', 'tool']);
    expect(JSON.stringify(out)).not.toContain('"b"');
  });
});

describe('cost and provider', () => {
  it('prices an exactly known model on the vendor API, as a running total', async () => {
    h.model = new MockLanguageModelV4({ doStream: [textStep('a'), textStep('b')] });
    const { msgs } = await run(['one', 'two']);
    const costs = msgs.filter((m) => m.type === 'result').map((m) => m.cost_usd);
    const turn = 80 * 2.5e-6 + 20 * 1.25e-6 + 10 * 10e-6;
    expect(costs[0]).toBeCloseTo(turn, 12);
    expect(costs[1]).toBeCloseTo(2 * turn, 12);
    expect(msgs.find((m) => m.type === 'result')).toMatchObject({
      input_tokens: 80,
      cache_read_input_tokens: 20,
    });
  });

  it('reports no cost for a model not priced exactly, or on a custom endpoint', async () => {
    h.model = new MockLanguageModelV4({ doStream: [textStep('a')] });
    const unpriced = await run(['one'], { model: 'gpt-5.5' });
    expect(unpriced.msgs.find((m) => m.type === 'result')?.cost_usd).toBeUndefined();
    h.model = new MockLanguageModelV4({ doStream: [textStep('a')] });
    const custom = await run(['one'], {
      vendor: undefined,
      providerConfig: { baseUrl: 'http://h/v1' },
    });
    expect(custom.msgs.find((m) => m.type === 'result')?.cost_usd).toBeUndefined();
  });

  it('runs a named base-url provider as OpenAI-compatible Chat Completions with its key', async () => {
    h.model = new MockLanguageModelV4({ doStream: [textStep('a')] });
    await run(['one'], {
      vendor: undefined,
      model: 'local-model',
      providerConfig: { kind: 'base-url', baseUrl: 'http://h/v1', authToken: 'tok' },
    });
    expect(h.opts).toMatchObject({ baseURL: 'http://h/v1', apiKey: 'tok' });
    expect(h.chat).toBe(true);
  });
});

describe('built-in tool handlers', () => {
  const tools = (o: Partial<Parameters<typeof buildBuiltinTools>[0]> = {}) =>
    Object.fromEntries(
      buildBuiltinTools({ cwd: dir, env: {}, hideEnv: [], ...o }).map((t) => [t.name, t]),
    );

  it('Edit replaces a unique match, refuses an ambiguous one, honours replace_all', async () => {
    writeFileSync(join(dir, 'f.txt'), 'a b a');
    const t = tools();
    await expect(
      t.Edit.handler({ file_path: 'f.txt', old_string: 'a', new_string: 'z' }),
    ).rejects.toThrow(/2 times/);
    await t.Edit.handler({ file_path: 'f.txt', old_string: 'b', new_string: 'y' });
    await t.Edit.handler({
      file_path: 'f.txt',
      old_string: 'a',
      new_string: 'z',
      replace_all: true,
    });
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('z y z');
    await expect(
      t.Edit.handler({ file_path: 'f.txt', old_string: 'q', new_string: 'r' }),
    ).rejects.toThrow(/not found/);
  });

  it('Read numbers lines and pages with offset and limit', async () => {
    writeFileSync(join(dir, 'r.txt'), 'l1\nl2\nl3\nl4');
    const { text } = await tools().Read.handler({ file_path: 'r.txt', offset: 2, limit: 2 });
    expect(text).toMatch(/^\s+2\tl2\n\s+3\tl3\n\[1 more lines; read on with offset 4\]$/);
  });

  it.skipIf(process.platform === 'win32')(
    'Bash reports output and exit code, without provider keys',
    async () => {
      const t = tools({
        env: { KEEP: 'yes', OPENAI_API_KEY: 'sk-x', ANTHROPIC_AUTH_TOKEN: 't' },
        hideEnv: ['OPENAI_API_KEY'],
      });
      const { text } = await t.Bash.handler({
        command:
          'echo "keep=$KEEP key=${OPENAI_API_KEY:-none} tok=${ANTHROPIC_AUTH_TOKEN:-none}"; exit 3',
      });
      expect(text).toContain('keep=yes key=none tok=none');
      expect(text).toContain('[exit code 3]');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'Bash kills a command that runs past its timeout',
    async () => {
      const started = Date.now();
      const { text } = await tools().Bash.handler({ command: 'sleep 20', timeout: 300 });
      expect(text).toContain('timed out after 300 ms');
      expect(Date.now() - started).toBeLessThan(10_000);
    },
  );

  it('refuses to load a file over the size limit into the daemon', async () => {
    writeFileSync(join(dir, 'huge.log'), '');
    truncateSync(join(dir, 'huge.log'), 11 * 1024 * 1024);
    await expect(tools().Read.handler({ file_path: 'huge.log' })).rejects.toThrow(/MB.*Bash/);
    await expect(
      tools().Edit.handler({ file_path: 'huge.log', old_string: 'a', new_string: 'b' }),
    ).rejects.toThrow(/MB/);
  });

  it('offers no Bash on Windows', () => {
    expect(Object.keys(tools({ platform: 'win32' }))).toEqual(['Read', 'Write', 'Edit']);
  });

  it.runIf(process.platform === 'darwin')(
    'Bash runs inside the Seatbelt authority mask',
    async () => {
      const { authorityMaskArgs } = await import('../orgrt/authority-mask.js');
      const home = join(dir, 'home');
      const work = join(dir, 'work');
      mkdirSync(join(home, '.monomind', 'dashboard-auth'), { recursive: true });
      mkdirSync(work, { recursive: true });
      writeFileSync(join(home, '.monomind', 'dashboard-auth', 'secret'), 'top-secret');
      const mask = authorityMaskArgs({
        home,
        env: { HOME: home },
        roots: [work],
        cwd: work,
        platform: 'darwin',
      });
      const { text } = await tools({ cwd: work, authorityMask: mask }).Bash.handler({
        command: `cat ${join(home, '.monomind', 'dashboard-auth', 'secret')}; echo after`,
      });
      expect(text).not.toContain('top-secret');
      expect(text).toContain('after');
    },
  );
});
