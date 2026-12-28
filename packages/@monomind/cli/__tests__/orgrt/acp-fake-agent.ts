/**
 * Reusable in-process fake ACP agent speaking JSON-RPC 2.0 over stdio emitters.
 * Used by acp-runner.test.ts without spawning an external binary or touching HOME.
 */
import { EventEmitter } from 'node:events';
import { vi } from 'vitest';
import type { AcpProcess, SpawnAcpProcess } from '../../src/orgrt/acp-types.js';

export type FakeRpcMsg = {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

export interface FakeAcpAgentBehavior {
  sessionId?: string;
  loadSession?: boolean;
  /** Replaces the advertised agentCapabilities wholesale. */
  agentCapabilities?: Record<string, unknown>;
  /** Optional configOptions returned by session/new and session/load. */
  configOptions?: Array<Record<string, unknown>>;
  /** Custom handler for session/set_config_option; defaults to accepting it. */
  onSetConfigOption?: (ctx: {
    id: number | string;
    params: Record<string, unknown>;
    respond: (id: number | string, result: Record<string, unknown>) => void;
    respondError: (id: number | string, code: number, message: string) => void;
  }) => void;
  replayOnLoad?: Record<string, unknown>[];
  onPrompt?: (ctx: {
    id: number | string;
    sessionId: string;
    text: string;
    turnIndex: number;
    notify: (method: string, params: Record<string, unknown>) => void;
    request: (method: string, params: Record<string, unknown>) => Promise<FakeRpcMsg>;
    respond: (id: number | string, result: Record<string, unknown>) => void;
    respondError: (id: number | string, code: number, message: string) => void;
  }) => void | Promise<void>;
  onCancel?: (sessionId: string) => void;
}

export function createFakeAcpAgent(behavior: FakeAcpAgentBehavior = {}) {
  const procEmitter = new EventEmitter();
  const stdoutEmitter = new EventEmitter();
  const stderrEmitter = new EventEmitter();
  const stdinEmitter = new EventEmitter();
  const received: FakeRpcMsg[] = [];
  const pendingClientResponses = new Map<number | string, (msg: FakeRpcMsg) => void>();
  let nextAgentReqId = 1000;
  let turnIndex = 0;
  let spawnedCommand: {
    command: string;
    argv: string[];
    env?: Record<string, string | undefined>;
  } | null = null;
  let inBuf = '';

  const emitLine = (obj: Record<string, unknown>) => {
    stdoutEmitter.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`));
  };

  const notify = (method: string, params: Record<string, unknown>) => emitLine({ method, params });
  const respond = (id: number | string, result: Record<string, unknown>) =>
    emitLine({ id, result });
  const respondError = (id: number | string, code: number, message: string) =>
    emitLine({ id, error: { code, message } });

  const request = (method: string, params: Record<string, unknown>): Promise<FakeRpcMsg> => {
    const id = nextAgentReqId++;
    return new Promise((resolve) => {
      pendingClientResponses.set(id, resolve);
      emitLine({ id, method, params });
    });
  };

  const handleInbound = (msg: FakeRpcMsg) => {
    received.push(msg);
    if (msg.method === undefined && msg.id !== undefined) {
      const waiter = pendingClientResponses.get(msg.id);
      if (waiter) {
        pendingClientResponses.delete(msg.id);
        waiter(msg);
      }
      return;
    }
    if (msg.method === 'initialize' && msg.id !== undefined) {
      respond(msg.id, {
        protocolVersion: 1,
        agentCapabilities: behavior.agentCapabilities ?? { loadSession: behavior.loadSession ?? true },
        agentInfo: { name: 'fake-acp', version: '0.1.0' },
      });
      return;
    }
    if (msg.method === 'session/new' && msg.id !== undefined) {
      respond(msg.id, {
        sessionId: behavior.sessionId ?? 'acp-sess-1',
        ...(behavior.configOptions !== undefined ? { configOptions: behavior.configOptions } : {}),
      });
      return;
    }
    if (msg.method === 'session/load' && msg.id !== undefined) {
      for (const update of behavior.replayOnLoad ?? []) {
        notify('session/update', { sessionId: msg.params?.sessionId, update });
      }
      respond(msg.id, {
        ...(behavior.configOptions !== undefined ? { configOptions: behavior.configOptions } : {}),
      });
      return;
    }
    if (msg.method === 'session/set_config_option' && msg.id !== undefined) {
      if (behavior.onSetConfigOption) {
        behavior.onSetConfigOption({
          id: msg.id,
          params: msg.params ?? {},
          respond,
          respondError,
        });
      } else {
        respond(msg.id, { configOptions: behavior.configOptions ?? [] });
      }
      return;
    }
    if (msg.method === 'session/cancel') {
      behavior.onCancel?.(String(msg.params?.sessionId ?? ''));
      return;
    }
    if (msg.method === 'session/prompt' && msg.id !== undefined) {
      const blocks = Array.isArray(msg.params?.prompt)
        ? (msg.params?.prompt as Array<{ text?: string }>)
        : [];
      const text = blocks.map((b) => b.text ?? '').join('\n');
      const sessionId = String(msg.params?.sessionId ?? behavior.sessionId ?? 'acp-sess-1');
      const idx = turnIndex++;
      if (behavior.onPrompt) {
        void behavior.onPrompt({
          id: msg.id,
          sessionId,
          text,
          turnIndex: idx,
          notify,
          request,
          respond,
          respondError,
        });
      } else {
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `echo: ${text}` },
          },
        });
        respond(msg.id, {
          stopReason: 'end_turn',
          usage: { inputTokens: 12, outputTokens: 8, cost: { amount: 0.001, currency: 'USD' } },
        });
      }
    }
  };

  const proc: AcpProcess = {
    stdin: {
      destroyed: false,
      writable: true,
      write: (chunk: string) => {
        inBuf += chunk;
        const lines = inBuf.split('\n');
        inBuf = lines.pop() ?? '';
        for (const line of lines) {
          const t = line.trim();
          if (!t) continue;
          queueMicrotask(() => handleInbound(JSON.parse(t) as FakeRpcMsg));
        }
        return true;
      },
      end: () => {
        proc.stdin.destroyed = true;
        proc.stdin.writable = false;
        queueMicrotask(() => procEmitter.emit('close', 0));
      },
      on: (ev, cb) => {
        stdinEmitter.on(ev, cb);
      },
    },
    stdout: {
      on: (ev, cb) => {
        stdoutEmitter.on(ev, cb);
      },
    },
    stderr: {
      on: (ev, cb) => {
        stderrEmitter.on(ev, cb);
      },
    },
    on: (ev, cb) => {
      procEmitter.on(ev, cb);
    },
    kill: vi.fn(() => {
      queueMicrotask(() => procEmitter.emit('close', 0));
    }),
    stop: vi.fn(),
  };

  const spawnFn: SpawnAcpProcess = (command, argv, opts) => {
    spawnedCommand = { command, argv, env: opts.env };
    return proc;
  };

  return {
    proc,
    spawnFn,
    received,
    getSpawned: () => spawnedCommand,
    emitClose: (code: number) => procEmitter.emit('close', code),
    emitStderr: (text: string) => stderrEmitter.emit('data', Buffer.from(text)),
  };
}
