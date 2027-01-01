/**
 * `agent exec --attach` on the runtimes that reach OpenRouter models through
 * their own image input (capability `agent-exec-attach-images`): pi, pi-rpc
 * and opencode get a picture as a real image part, and a model that cannot
 * take pictures is refused. Fakes only: no CLI runs, no model is called.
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
import { ImageInputError } from '../../src/orgrt/runner-image-input.js';
import { AGENT_PROTOCOL_CAPABILITIES } from '../../src/protocol-capabilities.js';

const oc = vi.hoisted(() => ({
  prompt: vi.fn(),
  providers: vi.fn(),
  config: vi.fn(),
}));

vi.mock('../../src/utils/optional-deps.js', () => ({
  ensureOptionalDependency: async () => ({
    createOpencodeClient: () => ({
      session: { create: async () => ({ data: { id: 's1' } }), promptAsync: oc.prompt },
      config: { providers: oc.providers, get: oc.config },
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
/** No such binary: pi's credential precheck must never run the real CLI. */
const NO_PI = '/nonexistent/pi';
const B64 = PNG.toString('base64');
const dir = mkdtempSync(join(tmpdir(), 'mm-native-img-'));
const png = join(dir, 'shot.png');
writeFileSync(png, PNG);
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
 *  one reply, and records what was written to stdin. */
function fakePi(model: Record<string, unknown> | undefined) {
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
        if (cmd.type === 'prompt')
          say(
            {
              type: 'agent_end',
              messages: [{ role: 'assistant', content: [{ type: 'text', text: 'a dot' }] }],
            },
            { type: 'agent_settled' },
          );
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
    expect(prompt.message).not.toContain(png);
    expect(pi.spawns[0]).toContain('--tools');
    expect(pi.spawns[0]).toContain('read,grep,find,ls');
    expect(pi.spawns[0].join(' ')).not.toContain(png);
    expect(out.some((m) => m.type === 'result')).toBe(true);
  });

  it.each([
    ['a text-only model', BLIND],
    ['no model in its state', undefined],
  ])('refuses %s without sending a prompt', async (_what, model) => {
    const pi = fakePi(model);
    await expect(
      drain(make(pi.spawn).run(runArgs({ model: 'openrouter/v/blind', images: [png] }))),
    ).rejects.toThrow(ImageInputError);
    expect(pi.sent.some((c) => c.type === 'prompt')).toBe(false);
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
  });

  const parts = () => oc.prompt.mock.calls[0][0].body.parts;
  const filePart = {
    type: 'file',
    mime: 'image/png',
    filename: 'image-1.png',
    url: `data:image/png;base64,${B64}`,
  };

  it('sends the picture as a data-URL file part after the text', async () => {
    await drain(opencode().run(runArgs({ model: 'openrouter/v/seeing', images: [png] })));
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }, filePart]);
    expect(JSON.stringify(parts())).not.toContain(dir);
  });

  it('checks the configured default model when the turn names none', async () => {
    oc.config.mockResolvedValue({ data: { model: 'openrouter/v/seeing' } });
    await drain(opencode().run(runArgs({ images: [png] })));
    expect(parts()).toContainEqual(filePart);
  });

  it.each([
    ['a text-only model', 'openrouter/v/blind'],
    ['a model opencode does not list', 'openrouter/v/unknown'],
    ['no model at all', undefined],
  ])('refuses %s without sending a prompt', async (_what, model) => {
    await expect(drain(opencode().run(runArgs({ model, images: [png] })))).rejects.toThrow(
      ImageInputError,
    );
    expect(oc.prompt).not.toHaveBeenCalled();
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

  async function exec(runtime: string, runner: AgentRunner) {
    return runAgentExec({
      runtime,
      prompt: 'look',
      attachments: [png, txt],
      cwd: dir,
      maxTurns: 3,
      toolTimeoutMs: 60_000,
      runnerOverride: runner,
      emit: (ev) => events.push(ev),
      stdin: new PassThrough(),
    });
  }

  it.each(['pi', 'pi-rpc', 'opencode'])('%s: the picture goes to images', async (runtime) => {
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
    expect(content).toBe(`look\n\nAttached files:\n- ${txt}`);
  });

  it('a refused picture ends as `unsupported`, fatal', async () => {
    const code = await exec('opencode', {
      async *run() {
        throw new ImageInputError('openrouter/v/blind cannot take image input');
      },
    });
    expect(code).toBe(1);
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      code: 'unsupported',
      fatal: true,
      message: expect.stringContaining('cannot take image input'),
    });
  });

  it('advertises agent-exec-attach-images', () => {
    expect(AGENT_PROTOCOL_CAPABILITIES).toContain('agent-exec-attach-images');
  });
});
