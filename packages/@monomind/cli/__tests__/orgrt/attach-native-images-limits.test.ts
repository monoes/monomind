/**
 * Regression tests for review findings on `agent-exec-attach-images`:
 * 1. A `pi` turn with a picture keeps JSON-mode time limits (45s startup grace,
 *    2h per-round turn timeout, no 10-minute silence kill) and does not run
 *    `pi auth check` (which a picture-less JSON-mode turn does not run).
 * 2. `opencode` resolves the active model as explicit → agent → session →
 *    config, including on `--resume`.
 */
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, AgentRunArgs } from '../../src/orgrt/agent-runner.js';
import { OpencodeAgentRunner } from '../../src/orgrt/opencode-runner.js';
import { PiRpcAgentRunner, type PiRpcProcess } from '../../src/orgrt/pi-rpc-runner.js';
import { PiAgentRunner } from '../../src/orgrt/pi-runner.js';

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
const B64 = PNG.toString('base64');
const NO_PI = '/nonexistent/pi';
const dir = mkdtempSync(join(tmpdir(), 'mm-native-img-reg-'));
const png = join(dir, 'shot.png');
writeFileSync(png, PNG);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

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

/** Controllable fake `pi --mode rpc` process for timer tests. */
function manualFakePi(model: Record<string, unknown>, opts: { autoGetState?: boolean } = {}) {
  const events = new EventEmitter();
  const stdout = new EventEmitter();
  const sent: Record<string, any>[] = [];
  const emit = (...lines: unknown[]) => {
    stdout.emit('data', Buffer.from(lines.map((l) => `${JSON.stringify(l)}\n`).join('')));
  };
  const kill = vi.fn(() => {
    events.emit('close', 0);
  });
  const proc: PiRpcProcess = {
    stdin: {
      write: (line: string) => {
        const cmd = JSON.parse(line);
        sent.push(cmd);
        if (opts.autoGetState !== false && cmd.type === 'get_state') {
          queueMicrotask(() =>
            emit({ type: 'response', command: 'get_state', success: true, data: { model } }),
          );
        }
      },
    },
    stdout: { on: (e, cb) => void stdout.on(e, cb) },
    stderr: { on: () => {} },
    on: (e: string, cb: (...a: any[]) => void) => void events.on(e, cb),
    kill,
  };
  const spawn = vi.fn(() => proc);
  return { spawn, sent, emit, kill, events };
}

/** Fake `pi` binary whose `auth check` always returns `not_ready` and logs calls. */
function writeNotReadyPiBin(home: string): { bin: string; logFile: string } {
  const bin = join(home, 'fake-pi-auth.cjs');
  const logFile = join(home, 'auth-check.log');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({ status: 'not_ready', provider: 'openrouter', reason: 'credentials_not_configured' }));
process.exit(1);
`,
  );
  chmodSync(bin, 0o755);
  return { bin, logFile };
}

const VISION = { provider: 'openrouter', id: 'v/seeing', input: ['text', 'image'] };
const BLIND = { provider: 'openrouter', id: 'v/blind', input: ['text'] };

describe('pi delegated picture turns: JSON-mode time limits and no auth pre-check', () => {
  it('survives >10 minutes of silence (e.g. long bash sleep) without being killed', async () => {
    vi.useFakeTimers();
    try {
      const pi = manualFakePi(BLIND);
      const done = drain(
        new PiAgentRunner(NO_PI, pi.spawn).run(
          runArgs({ model: 'openrouter/v/blind', images: [png] }),
        ),
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(pi.sent.map((c) => c.type)).toEqual(['get_state', 'prompt']);

      // Simulate a 630s silent bash tool execution (past pi-rpc's 10m silence watchdog).
      pi.emit({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash' });
      await vi.advanceTimersByTimeAsync(630_000);
      expect(pi.kill).not.toHaveBeenCalled();

      pi.emit(
        { type: 'tool_execution_end', toolCallId: 'c1', isError: false, result: 'done' },
        {
          type: 'agent_end',
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'slept ok' }] }],
        },
        { type: 'agent_settled' },
      );
      await vi.advanceTimersByTimeAsync(10);

      const out = await done;
      expect(out.some((m) => m.type === 'assistant' && m.text === 'slept ok')).toBe(true);
      expect(out.some((m) => m.type === 'result' && m.subtype === 'success')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces the 2-hour per-round turn timeout even when intermediate events keep arriving', async () => {
    vi.useFakeTimers();
    try {
      const pi = manualFakePi(VISION);
      const done = drain(
        new PiAgentRunner(NO_PI, pi.spawn).run(
          runArgs({ model: 'openrouter/v/seeing', images: [png] }),
        ),
      );
      done.catch(() => {});
      await vi.advanceTimersByTimeAsync(10);

      // Keep emitting events every 5 minutes so a silence watchdog would never fire.
      for (let i = 0; i < 23; i++) {
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
        pi.emit({ type: 'turn_start' });
      }
      expect(pi.kill).not.toHaveBeenCalled();

      // Advance past the 2-hour JSON-mode turn timeout.
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
      expect(pi.kill).toHaveBeenCalledWith('SIGTERM');
      await expect(done).rejects.toThrow(/exceeded the 2h turn timeout/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still enforces the 45s startup grace when pi produces no output at all', async () => {
    vi.useFakeTimers();
    try {
      const pi = manualFakePi(VISION, { autoGetState: false });
      const done = drain(
        new PiAgentRunner(NO_PI, pi.spawn).run(
          runArgs({ model: 'openrouter/v/seeing', images: [png] }),
        ),
      );
      done.catch(() => {});
      await vi.advanceTimersByTimeAsync(46_000);
      expect(pi.kill).toHaveBeenCalledWith('SIGTERM');
      await expect(done).rejects.toThrow(/no output within 45s/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses the 2h round timeout during org tool rounds and resets it for the next round', async () => {
    vi.useFakeTimers();
    try {
      const pi = manualFakePi(VISION);
      let releaseTool = () => {};
      const blocked = new Promise<void>((r) => {
        releaseTool = r;
      });
      const args = runArgs({
        model: 'openrouter/v/seeing',
        images: [png],
        tools: [
          {
            name: 'ask_human',
            description: 'ask',
            schema: {},
            handler: async () => {
              await blocked;
              return { text: 'ok' };
            },
          },
        ],
      });
      const done = drain(new PiAgentRunner(NO_PI, pi.spawn).run(args));
      await vi.advanceTimersByTimeAsync(10);

      const fence = '```tool_call\n{"name":"ask_human","arguments":{}}\n```';
      pi.emit(
        {
          type: 'agent_end',
          willRetry: false,
          messages: [{ role: 'assistant', content: [{ type: 'text', text: fence }] }],
        },
        { type: 'agent_settled' },
      );
      await vi.advanceTimersByTimeAsync(10);

      // Tool call blocks past 2 hours; must not time out pi.
      await vi.advanceTimersByTimeAsync(2.5 * 60 * 60 * 1000);
      expect(pi.kill).not.toHaveBeenCalled();

      releaseTool();
      await vi.advanceTimersByTimeAsync(10);
      pi.emit(
        {
          type: 'agent_end',
          willRetry: false,
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'all done' }] }],
        },
        { type: 'agent_settled' },
      );
      await vi.advanceTimersByTimeAsync(10);

      const out = await done;
      expect(out.some((m) => m.type === 'assistant' && m.text === 'all done')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not run pi auth check on a pi picture turn (unlike direct pi-rpc)', async () => {
    const sub = mkdtempSync(join(dir, 'auth-'));
    const { bin, logFile } = writeNotReadyPiBin(sub);

    // Direct `pi` with a picture: skips `pi auth check`, spawns, and completes.
    const pi = manualFakePi(VISION);
    const done = drain(
      new PiAgentRunner(bin, pi.spawn).run(
        runArgs({ model: 'openrouter/v/seeing', images: [png] }),
      ),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(pi.spawn).toHaveBeenCalledTimes(1);
    expect(existsSync(logFile)).toBe(false);

    pi.emit(
      {
        type: 'agent_end',
        messages: [{ role: 'assistant', content: [{ type: 'text', text: 'extension auth ok' }] }],
      },
      { type: 'agent_settled' },
    );
    const out = await done;
    expect(out.some((m) => m.type === 'assistant' && m.text === 'extension auth ok')).toBe(true);

    // Direct `pi-rpc` keeps running `pi auth check` and rejecting `not_ready`.
    const rpcPi = manualFakePi(VISION);
    await expect(
      drain(
        new PiRpcAgentRunner(bin, rpcPi.spawn).run(
          runArgs({ model: 'openrouter/v/seeing', images: [png] }),
        ),
      ),
    ).rejects.toThrow(/missing API key/);
    expect(rpcPi.spawn).not.toHaveBeenCalled();
    expect(existsSync(logFile)).toBe(true);
  });

  it('direct pi-rpc still keeps its 10-minute silence watchdog and reports 600s, not 45s', async () => {
    vi.useFakeTimers();
    try {
      const pi = manualFakePi(BLIND);
      const done = drain(
        new PiRpcAgentRunner(NO_PI, pi.spawn).run(
          runArgs({ model: 'openrouter/v/blind', images: [png] }),
        ),
      );
      done.catch(() => {});
      await vi.advanceTimersByTimeAsync(10);
      pi.emit({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash' });
      await vi.advanceTimersByTimeAsync(635_000);
      expect(pi.kill).toHaveBeenCalledWith('SIGTERM');
      await expect(done).rejects.toThrow(/no output within 600s/i);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('opencode: model resolution order explicit -> agent -> session -> config', () => {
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

  it('prefers agent.build.model (blind) over a resumed session model (seeing) and omits image parts', async () => {
    oc.config.mockResolvedValue({
      data: {
        agent: { build: { model: 'openrouter/v/blind' } },
      },
    });
    oc.sessionMessages.mockResolvedValue({
      data: [
        {
          info: { role: 'user', model: { providerID: 'openrouter', modelID: 'v/seeing' } },
          parts: [],
        },
      ],
    });
    await drain(opencode().run(runArgs({ resume: 's1', images: [png] })));
    expect(body().model).toBeUndefined();
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }]);
  });

  it('prefers agent.build.model (seeing) over a resumed session model (blind) and attaches the image part', async () => {
    oc.config.mockResolvedValue({
      data: {
        agent: { build: { model: 'openrouter/v/seeing' } },
      },
    });
    oc.sessionMessages.mockResolvedValue({
      data: [
        {
          info: { role: 'assistant', providerID: 'openrouter', modelID: 'v/blind' },
          parts: [],
        },
      ],
    });
    await drain(opencode().run(runArgs({ resume: 's1', images: [png] })));
    expect(body().model).toBeUndefined();
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }, filePart]);
  });

  it('prefers app.agents() default_agent model over a resumed session model', async () => {
    oc.config.mockResolvedValue({
      data: { default_agent: 'custom', model: 'openrouter/v/blind' },
    });
    oc.agents.mockResolvedValue({
      data: [
        { name: 'custom', mode: 'primary', model: { providerID: 'openrouter', modelID: 'v/seeing' } },
      ],
    });
    oc.sessionMessages.mockResolvedValue({
      data: [
        {
          info: { role: 'user', model: { providerID: 'openrouter', modelID: 'v/blind' } },
          parts: [],
        },
      ],
    });
    await drain(opencode().run(runArgs({ resume: 's1', images: [png] })));
    expect(body().model).toBeUndefined();
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }, filePart]);
  });

  it('prefers app.agents() blind default_agent model over a resumed seeing session model', async () => {
    oc.config.mockResolvedValue({
      data: { default_agent: 'custom', model: 'openrouter/v/seeing' },
    });
    oc.agents.mockResolvedValue({
      data: [
        { name: 'custom', mode: 'primary', model: { providerID: 'openrouter', modelID: 'v/blind' } },
      ],
    });
    oc.sessionMessages.mockResolvedValue({
      data: [
        {
          info: { role: 'user', model: { providerID: 'openrouter', modelID: 'v/seeing' } },
          parts: [],
        },
      ],
    });
    await drain(opencode().run(runArgs({ resume: 's1', images: [png] })));
    expect(body().model).toBeUndefined();
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }]);
  });

  it('prefers explicit --model over agent, session, and config on resume', async () => {
    oc.config.mockResolvedValue({
      data: {
        model: 'openrouter/v/blind',
        agent: { build: { model: 'openrouter/v/blind' } },
      },
    });
    oc.sessionMessages.mockResolvedValue({
      data: [
        {
          info: { role: 'user', model: { providerID: 'openrouter', modelID: 'v/blind' } },
          parts: [],
        },
      ],
    });
    await drain(
      opencode().run(runArgs({ model: 'openrouter/v/seeing', resume: 's1', images: [png] })),
    );
    expect(body().model).toEqual({ providerID: 'openrouter', modelID: 'v/seeing' });
    expect(parts()).toEqual([{ type: 'text', text: 'what is this' }, filePart]);
  });
});
