/**
 * `agent exec --attach` on the runtimes that reach OpenRouter models through
 * their own image input (capability `agent-exec-attach-images`): pi, pi-rpc
 * and opencode get a valid picture as an image part when the active model takes
 * images, while keeping all attached file paths in the prompt so vision models
 * can still locate files and text-only models keep working without a fatal
 * error. Fakes only: no CLI runs, no model is called.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentExec } from '../../src/orgrt/agent-exec.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OpencodeAgentRunner } from '../../src/orgrt/opencode-runner.js';
import { PiRpcAgentRunner, type PiRpcProcess } from '../../src/orgrt/pi-rpc-runner.js';
import { PiAgentRunner } from '../../src/orgrt/pi-runner.js';
import { AGENT_PROTOCOL_CAPABILITIES } from '../../src/protocol-capabilities.js';

const oc = vi.hoisted(() => ({
  prompt: vi.fn(),
  providers: vi.fn(),
  config: vi.fn(),
  sessionGet: vi.fn(),
  sessionMessages: vi.fn(),
  agents: vi.fn(),
}));

vi.mock('../../src/utils/optional-deps.js', () => ({
  ensureOptionalDependency: async () => ({
    createOpencodeClient: () => ({
      session: {
        create: async () => ({ data: { id: 's1' } }),
        get: oc.sessionGet,
        messages: oc.sessionMessages,
        promptAsync: oc.prompt,
      },
      config: { providers: oc.providers, get: oc.config },
      app: { agents: oc.agents },
      event: {
        subscribe: async () => ({
          stream: (async function* () {
            yield { type: 'server.connected', properties: {} };
            yield { type: 'session.idle', properties: { sessionID: 's1' } };
          })(),
        }),
      },
    }),
  }),
}));

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const JUNK_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('not really a png, just junk bytes'),
]);
/** No such binary: pi's credential precheck must never run the real CLI. */
const NO_PI = '/nonexistent/pi';
const B64 = PNG.toString('base64');
const dir = mkdtempSync(join(tmpdir(), 'mm-native-img-'));
const png = join(dir, 'shot.png');
writeFileSync(png, PNG);
const junkPng = join(dir, 'corrupt.png');
writeFileSync(junkPng, JUNK_PNG);
const txt = join(dir, 'notes.txt');
writeFileSync(txt, 'plain notes');

function runArgs(over: Partial<AgentRunArgs> = {}): AgentRunArgs {
  return {
    tools: [],
    prompt: (async function* () {
      yield 'what is this';
    })(),
    systemPrompt: 'sys',
    cwd: dir,
    env: {},
    maxTurns: 4,
    ...over,
  } as AgentRunArgs;
}

async function drain(run: AsyncIterable<AgentMessage>): Promise<AgentMessage[]> {
  const out: AgentMessage[] = [];
  for await (const m of run) out.push(m);
  return out;
}

/** A fake `pi --mode rpc`: answers get_state with `model`, every prompt with
 *  one reply (or a rejected-prompt error when `promptError` is set), and
 *  records what was written to stdin. */
function fakePi(model: Record<string, unknown> | undefined, promptError?: string) {
  const events = new EventEmitter();
  const stdout = new EventEmitter();
  const sent: Record<string, any>[] = [];
  const say = (...lines: unknown[]) =>
    setImmediate(() =>
      stdout.emit('data', Buffer.from(lines.map((l) => `${JSON.stringify(l)}\n`).join(''))),
    );
  const proc: PiRpcProcess = {
    stdin: {
      write: (line: string) => {
        const cmd = JSON.parse(line);
        sent.push(cmd);
        if (cmd.type === 'get_state')
          say({ type: 'response', command: 'get_state', success: true, data: { model } });
        if (cmd.type === 'prompt') {
          if (promptError) {
            say({ type: 'response', command: 'prompt', success: false, error: promptError });
          } else {
            say(
              {
                type: 'agent_end',
                messages: [{ role: 'assistant', content: [{ type: 'text', text: 'a dot' }] }],
              },
              { type: 'agent_settled' },
            );
          }
        }
      },
    },
    stdout: { on: (e, cb) => void stdout.on(e, cb) },
    stderr: { on: () => {} },
    on: (e: string, cb: (...a: any[]) => void) => void events.on(e, cb),
    kill: () => void events.emit('close', 0),
  };
  const spawns: string[][] = [];
  const spawn = (_bin: string, argv: string[]) => {
    spawns.push(argv);
    return proc;
  };
  return { spawn, sent, spawns };
}

const VISION = { provider: 'openrouter', id: 'v/seeing', input: ['text', 'image'] };
const BLIND = { provider: 'openrouter', id: 'v/blind', input: ['text'] };
const UNKNOWN = { provider: 'unknown', id: 'unknown', input: ['text'] };

describe.each([
  ['pi', (spawn: any) => new PiAgentRunner(NO_PI, spawn)],
  ['pi-rpc', (spawn: any) => new PiRpcAgentRunner(NO_PI, spawn)],
])('%s: pictures', (_name, make) => {
  it('sends the picture as an image part of the prompt, and nothing wider', async () => {
    const pi = fakePi(VISION);
    const out = await drain(
      make(pi.spawn).run(
        runArgs({ model: 'openrouter/v/seeing', images: [png], sandbox: 'read-only' }),
      ),
    );
    const prompt = pi.sent.find((c) => c.type === 'prompt')!;
    expect(prompt.images).toEqual([{ type: 'image', data: B64, mimeType: 'image/png' }]);
    expect(pi.spawns[0]).toContain('--tools');
    expect(pi.spawns[0]).toContain('read,grep,find,ls');
    expect(pi.spawns[0].join(' ')).not.toContain(png);
    expect(out.some((m) => m.type === 'result')).toBe(true);
  });

  it.each([
    ['a text-only model', BLIND],
    ['no model in its state', undefined],
  ])('falls back without image parts for %s instead of failing', async (_what, model) => {
    const pi = fakePi(model);
    const out = await drain(
      make(pi.spawn).run(runArgs({ model: 'openrouter/v/blind', images: [png] })),
    );
    const prompt = pi.sent.find((c) => c.type === 'prompt')!;
    expect(prompt.images).toBeUndefined();
    expect(out.some((m) => m.type === 'result')).toBe(true);
  });

  it('skips corrupt PNG header + junk instead of sending invalid image parts', async () => {
    const pi = fakePi(VISION);
    const out = await drain(
      make(pi.spawn).run(runArgs({ model: 'openrouter/v/seeing', images: [junkPng] })),
    );
    const prompt = pi.sent.find((c) => c.type === 'prompt')!;
    expect(prompt.images).toBeUndefined();
    expect(out.some((m) => m.type === 'result')).toBe(true);
  });

  it('reports auth (not unsupported) when pi has no credentials and get_state returns provider unknown', async () => {
    const pi = fakePi(UNKNOWN, 'No API key found for openrouter.');
    const events: Record<string, any>[] = [];
    const code = await runAgentExec({
      runtime: _name,
      prompt: 'look',
      attachments: [png],
      cwd: dir,
      maxTurns: 3,
      toolTimeoutMs: 60_000,
      runnerOverride: make(pi.spawn),
      emit: (ev) => events.push(ev),
      stdin: new PassThrough(),
    });
    expect(code).toBe(1);
    expect(pi.sent.some((c) => c.type === 'prompt')).toBe(true);
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      code: 'auth',
      fatal: true,
    });
  });
});

it('pi-rpc: pictures go with the first prompt message only; none = no get_state', async () => {
  const pi = fakePi(VISION);
  await drain(
    new PiRpcAgentRunner(NO_PI, pi.spawn).run(
      runArgs({
        images: [png],
        prompt: (async function* () {
          yield 'one';
          yield 'two';
        })(),
      }),
    ),
  );
  const prompts = pi.sent.filter((c) => c.type === 'prompt');
  expect(prompts.map((c) => c.images?.length ?? 0)).toEqual([1, 0]);

  const plain = fakePi(VISION);
  await drain(new PiRpcAgentRunner(NO_PI, plain.spawn).run(runArgs()));
  expect(plain.sent.map((c) => c.type)).toEqual(['prompt']);
});

describe('opencode: pictures', () => {
  const providers = {
    data: {
      providers: [
        {
          id: 'openrouter',
          models: {
            'v/seeing': { capabilities: { input: { image: true } } },
            'v/blind': { capabilities: { input: { image: false } } },
          },
        },
      ],
    },
  };
  const opencode = () => new OpencodeAgentRunner('http://127.0.0.1:1');

  beforeEach(() => {
    oc.prompt.mockReset().mockResolvedValue({});
    oc.providers.mockReset().mockResolvedValue(providers);
    oc.config.mockReset().mockResolvedValue({ data: {} });
    oc.sessionGet.mockReset().mockResolvedValue({ data: { id: 's1' } });
    oc.sessionMessages.mockReset().mockResolvedValue({ data: [] });
    oc.agents.mockReset().mockResolvedValue({ data: [] });
  });

  const body = () => oc.prompt.mock.calls[0][0].body;
  const parts = () => body().parts;
  const filePart = {
    type: 'file',
    mime: 'image/png',
    filename: 'image-1.png',
    url: `data:image/png;base64,${B64}`,
  };

  it('sends the picture as a data-URL file part after the text', async () => {
    await drain(opencode().run(runArgs({ model: 'openrouter/v/seeing', images: [png] })));
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }, filePart]);
    expect(body().model).toEqual({ providerID: 'openrouter', modelID: 'v/seeing' });
  });

  it('checks the configured default model without pinning body.model when the turn names none', async () => {
    oc.config.mockResolvedValue({ data: { model: 'openrouter/v/seeing' } });
    await drain(opencode().run(runArgs({ images: [png] })));
    expect(parts()).toContainEqual(filePart);
    expect(body().model).toBeUndefined();
  });

  it('does not switch from agent.build.model (blind) to config.model (seeing) when attaching a picture', async () => {
    oc.config.mockResolvedValue({
      data: {
        model: 'openrouter/v/seeing',
        agent: { build: { model: 'openrouter/v/blind' } },
      },
    });
    await drain(opencode().run(runArgs({ images: [png] })));
    expect(body().model).toBeUndefined();
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }]);
  });

  it('uses agent.build.model (seeing) over config.model (blind) and attaches the image part', async () => {
    oc.config.mockResolvedValue({
      data: {
        model: 'openrouter/v/blind',
        agent: { build: { model: 'openrouter/v/seeing' } },
      },
    });
    await drain(opencode().run(runArgs({ images: [png] })));
    expect(body().model).toBeUndefined();
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }, filePart]);
  });

  it('respects config.default_agent and app.agents() when resolving the agent model', async () => {
    oc.config.mockResolvedValue({
      data: {
        model: 'openrouter/v/blind',
        default_agent: 'custom',
      },
    });
    oc.agents.mockResolvedValue({
      data: [
        {
          name: 'custom',
          mode: 'primary',
          model: { providerID: 'openrouter', modelID: 'v/seeing' },
        },
      ],
    });
    await drain(opencode().run(runArgs({ images: [png] })));
    expect(body().model).toBeUndefined();
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }, filePart]);
  });

  it('uses a resumed session model (seeing) before config.model (blind) and attaches the image part', async () => {
    oc.config.mockResolvedValue({ data: { model: 'openrouter/v/blind' } });
    oc.sessionMessages.mockResolvedValue({
      data: [
        {
          info: {
            role: 'user',
            model: { providerID: 'openrouter', modelID: 'v/seeing' },
          },
          parts: [],
        },
      ],
    });
    await drain(opencode().run(runArgs({ resume: 's1', images: [png] })));
    expect(body().model).toBeUndefined();
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }, filePart]);
  });

  it('uses a resumed session model (blind) before config.model (seeing) and omits image parts', async () => {
    oc.config.mockResolvedValue({ data: { model: 'openrouter/v/seeing' } });
    oc.sessionMessages.mockResolvedValue({
      data: [
        {
          info: {
            role: 'assistant',
            providerID: 'openrouter',
            modelID: 'v/blind',
          },
          parts: [],
        },
      ],
    });
    await drain(opencode().run(runArgs({ resume: 's1', images: [png] })));
    expect(body().model).toBeUndefined();
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }]);
  });

  it.each([
    ['a text-only model', 'openrouter/v/blind'],
    ['a model opencode does not list', 'openrouter/v/unknown'],
    ['no model at all', undefined],
  ])('falls back to text-only prompt for %s instead of throwing', async (_what, model) => {
    await drain(opencode().run(runArgs({ model, images: [png] })));
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }]);
  });

  it('skips corrupt PNG header + junk instead of sending invalid file parts', async () => {
    await drain(opencode().run(runArgs({ model: 'openrouter/v/seeing', images: [junkPng] })));
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }]);
  });

  it('without pictures the prompt is the one text part and nothing is looked up', async () => {
    await drain(opencode().run(runArgs({ model: 'openrouter/v/blind' })));
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }]);
    expect(oc.providers).not.toHaveBeenCalled();
  });
});

describe('agent exec', () => {
  const events: Record<string, any>[] = [];
  beforeEach(() => {
    events.length = 0;
  });

  async function exec(runtime: string, runner: AgentRunner, attachments = [png, txt]) {
    return runAgentExec({
      runtime,
      prompt: 'look',
      attachments,
      cwd: dir,
      maxTurns: 3,
      toolTimeoutMs: 60_000,
      runnerOverride: runner,
      emit: (ev) => events.push(ev),
      stdin: new PassThrough(),
    });
  }

  it.each(['pi', 'pi-rpc', 'opencode'])(
    '%s: sends valid pictures to images while keeping all file paths in Attached files',
    async (runtime) => {
      let seen: AgentRunArgs | undefined;
      let content: unknown;
      await exec(runtime, {
        async *run(args) {
          seen = args;
          for await (const m of args.prompt) content = m.message.content;
          yield { type: 'result', subtype: 'success', is_error: false };
        },
      });
      expect(seen?.images).toEqual([png]);
      expect(content).toBe(`look\n\nAttached files:\n- ${png}\n- ${txt}`);
    },
  );

  it.each(['pi', 'pi-rpc', 'opencode'])(
    '%s: treats PNG header + junk as a plain file path (not an image part)',
    async (runtime) => {
      let seen: AgentRunArgs | undefined;
      let content: unknown;
      await exec(
        runtime,
        {
          async *run(args) {
            seen = args;
            for await (const m of args.prompt) content = m.message.content;
            yield { type: 'result', subtype: 'success', is_error: false };
          },
        },
        [junkPng, txt],
      );
      expect(seen?.images).toBeUndefined();
      expect(content).toBe(`look\n\nAttached files:\n- ${junkPng}\n- ${txt}`);
    },
  );

  it('advertises agent-exec-attach-images', () => {
    expect(AGENT_PROTOCOL_CAPABILITIES).toContain('agent-exec-attach-images');
  });
});
