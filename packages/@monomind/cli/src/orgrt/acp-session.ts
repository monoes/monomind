// packages/@monomind/cli/src/orgrt/acp-session.ts
/**
 * Stdio JSON-RPC 2.0 transport and process lifecycle for AcpAgentRunner:
 * spawns the ACP subprocess (with optional authority mask & process-group
 * tracking), queues inbound frames, handles abort/watchdogs, and tears down
 * cleanly with SIGTERM -> SIGKILL escalation.
 */

import type { AcpBusBridge } from './acp-bus.js';
import { AcpJsonRpcDecoder, encodeJsonRpc } from './acp-protocol.js';
import type {
  AcpProcess,
  AcpRunArgs,
  AcpRunnerOptions,
  JsonRpcMessage,
  SpawnAcpProcess,
} from './acp-types.js';
import { killOnAbort } from './agent-runner.js';
import { maskedCommand } from './authority-mask.js';
import { awakeInterval, awakeTimeout, hostSleep } from './host-suspend.js';
import { realBinary } from './launcher-binary.js';
import { spawnRunnerProcess } from './process-group-spawn.js';
import { omitAnthropicManagedKeys } from './provider.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
const DEFAULT_TURN_SILENCE_MS = 10 * 60 * 1000;
const DEFAULT_EXIT_GRACE_MS = 5_000;

export const defaultSpawnAcpProcess: SpawnAcpProcess = (command, argv, options, args) => {
  const proc = spawnRunnerProcess(
    command,
    argv,
    { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] },
    args,
  );
  const child = proc.child;
  return {
    stdin: child.stdin as AcpProcess['stdin'],
    stdout: child.stdout as AcpProcess['stdout'],
    stderr: child.stderr ?? undefined,
    on: (event, cb) => child.on(event, cb),
    kill: (signal) => proc.target.kill(signal),
    stop: () => proc.stop(),
    sampleNow: () => proc.sampleNow(),
  };
};

export type AcpQueueEvent =
  | { kind: 'rpc'; msg: JsonRpcMessage }
  | { kind: 'closed'; code: number | null }
  | { kind: 'error'; error: Error }
  | { kind: 'aborted' }
  | { kind: 'timeout'; phase: string };

export interface AcpConnection {
  send(payload: Omit<JsonRpcMessage, 'jsonrpc'>): void;
  sendRequest(method: string, params: Record<string, unknown>): number;
  nextEvent(): Promise<AcpQueueEvent>;
  waitForResponse(reqId: number, label: string): Promise<JsonRpcMessage>;
  /** Wait up to `timeoutMs` for an optional startup request (e.g. model
   *  selection) without killing the session or leaking a waiter on timeout. */
  waitForOptionalResponse(
    reqId: number,
    label: string,
    timeoutMs: number,
  ): Promise<{ ok: true; msg: JsonRpcMessage } | { ok: false; reason: string }>;
  fatalError(ev: Exclude<AcpQueueEvent, { kind: 'rpc' }>): Error;
  setSessionId(id: string): void;
  markReady(): void;
  setTurnInFlight(active: boolean): void;
  setFenceToolInFlight(active: boolean): void;
  sampleNow(): void;
  dispose(): void;
}

export function openAcpConnection(params: {
  bin: string;
  argv: string[];
  args: AcpRunArgs;
  opts: AcpRunnerOptions;
  spawnFn: SpawnAcpProcess;
  bus: AcpBusBridge;
}): AcpConnection {
  const { bin, argv, args, opts, spawnFn, bus } = params;
  const resolvedBin = spawnFn === defaultSpawnAcpProcess ? realBinary(bin) : bin;

  // Strip ambient ANTHROPIC_* credentials (o-18 env boundary); explicit args.env wins.
  const env: Record<string, string | undefined> = {
    ...omitAnthropicManagedKeys(process.env),
    ...args.env,
  };
  const [cmd, cmdArgs] = maskedCommand(args.authorityMask, resolvedBin, argv);
  const proc = spawnFn(cmd, cmdArgs, { cwd: args.cwd, env }, args);

  let stderrTail = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4000);
  });

  const decoder = new AcpJsonRpcDecoder();
  const queue: AcpQueueEvent[] = [];
  const waiters: Array<(ev: AcpQueueEvent) => void> = [];
  let closed = false;
  let exited = false;
  let closeCode: number | null = null;
  let lastStdoutAt = hostSleep.awake();
  let activeSessionId: string | undefined = args.resume;
  let nextReqId = 1;
  let ready = false;
  let turnInFlight = false;
  let fenceToolInFlight = false;

  const push = (ev: AcpQueueEvent) => {
    const w = waiters.shift();
    if (w) w(ev);
    else queue.push(ev);
  };

  proc.stdout.on('data', (chunk: Buffer) => {
    lastStdoutAt = hostSleep.awake();
    for (const msg of decoder.feed(chunk)) push({ kind: 'rpc', msg });
  });
  proc.on('close', (code) => {
    for (const msg of decoder.flush()) push({ kind: 'rpc', msg });
    closed = true;
    exited = true;
    closeCode = typeof code === 'number' ? code : null;
    push({ kind: 'closed', code: closeCode });
  });
  proc.on('error', (err) => {
    closed = true;
    push({ kind: 'error', error: err instanceof Error ? err : new Error(String(err)) });
  });
  proc.stdin.on?.('error', (err) => {
    if (closed) return;
    closed = true;
    push({
      kind: 'error',
      error: new Error(`AcpAgentRunner: stdin write failed: ${err.message}`),
    });
  });

  const send = (payload: Omit<JsonRpcMessage, 'jsonrpc'>): void => {
    if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable !== false) {
      proc.stdin.write(encodeJsonRpc(payload));
    }
  };

  const sendRequest = (method: string, reqParams: Record<string, unknown>): number => {
    const id = nextReqId++;
    send({ id, method, params: reqParams });
    return id;
  };

  const nextEvent = (): Promise<AcpQueueEvent> => {
    const queued = queue.shift();
    if (queued) return Promise.resolve(queued);
    if (closed) return Promise.resolve({ kind: 'closed', code: closeCode });
    return new Promise((resolve) => waiters.push(resolve));
  };

  const exitGraceMs = opts.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const killProcess = (): void => {
    try {
      proc.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    killTimer = setTimeout(() => {
      if (exited) return;
      try {
        proc.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }, exitGraceMs);
    killTimer.unref?.();
  };

  const unsubscribeAbort = killOnAbort(args.signal, {
    kill: () => {
      if (closed) return;
      if (activeSessionId) {
        send({ method: 'session/cancel', params: { sessionId: activeSessionId } });
        bus.session('cancelled', { sessionId: activeSessionId, reason: 'abort' });
      }
      closed = true;
      killProcess();
      push({ kind: 'aborted' });
    },
  });

  const startupMs = opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const startupTimer = awakeTimeout(() => {
    if (!ready && !closed) {
      closed = true;
      killProcess();
      push({ kind: 'timeout', phase: 'startup' });
    }
  }, startupMs);
  startupTimer.unref();

  const silenceMs = opts.turnSilenceTimeoutMs ?? DEFAULT_TURN_SILENCE_MS;
  const silenceWatchdog = awakeInterval(
    () => {
      if (closed || !turnInFlight || fenceToolInFlight) return;
      if (hostSleep.awake() - lastStdoutAt > silenceMs) {
        closed = true;
        killProcess();
        push({ kind: 'timeout', phase: 'turn' });
      }
    },
    Math.min(30_000, Math.max(1_000, Math.floor(silenceMs / 2))),
  );
  silenceWatchdog.unref();

  const fatalError = (ev: Exclude<AcpQueueEvent, { kind: 'rpc' }>): Error => {
    const tail = stderrTail ? `\nstderr: ${stderrTail.slice(-500)}` : '';
    if (ev.kind === 'error') return ev.error;
    if (ev.kind === 'aborted') return new Error('AcpAgentRunner: turn aborted by caller');
    if (ev.kind === 'timeout') {
      return new Error(`AcpAgentRunner: ACP agent timed out during ${ev.phase}${tail}`);
    }
    return new Error(
      `AcpAgentRunner: ACP agent exited unexpectedly (code=${String(ev.code)})${tail}`,
    );
  };

  const waitForResponse = async (reqId: number, label: string): Promise<JsonRpcMessage> => {
    for (;;) {
      const ev = await nextEvent();
      if (ev.kind !== 'rpc') throw fatalError(ev);
      const m = ev.msg;
      if (m.id === reqId && m.method === undefined) {
        if (m.error) {
          throw new Error(
            `AcpAgentRunner: ${label} failed: ${m.error.message ?? JSON.stringify(m.error)}`,
          );
        }
        return m;
      }
      // Ignore session/update replay notifications during initialize or session/load.
      if (m.method !== undefined && m.id !== undefined) {
        send({
          id: m.id,
          error: { code: -32601, message: `Method not supported: ${m.method}` },
        });
      }
    }
  };

  const nextEventWithin = (ms: number): Promise<AcpQueueEvent | null> => {
    const queued = queue.shift();
    if (queued) return Promise.resolve(queued);
    if (closed) return Promise.resolve({ kind: 'closed', code: closeCode });
    if (ms <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      const onEvent = (ev: AcpQueueEvent) => {
        clearTimeout(timer);
        resolve(ev);
      };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onEvent);
        if (idx >= 0) waiters.splice(idx, 1);
        resolve(null);
      }, ms);
      timer.unref?.();
      waiters.push(onEvent);
    });
  };

  const waitForOptionalResponse = async (
    reqId: number,
    label: string,
    timeoutMs: number,
  ): Promise<{ ok: true; msg: JsonRpcMessage } | { ok: false; reason: string }> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      const ev = await nextEventWithin(remaining);
      if (ev === null) {
        return { ok: false, reason: `${label} timed out after ${timeoutMs}ms` };
      }
      if (ev.kind !== 'rpc') {
        return { ok: false, reason: fatalError(ev).message };
      }
      const m = ev.msg;
      if (m.id === reqId && m.method === undefined) {
        if (m.error) {
          return {
            ok: false,
            reason: `${label} failed: ${m.error.message ?? JSON.stringify(m.error)}`,
          };
        }
        return { ok: true, msg: m };
      }
      if (m.method !== undefined && m.id !== undefined) {
        send({
          id: m.id,
          error: { code: -32601, message: `Method not supported: ${m.method}` },
        });
      }
    }
  };

  return {
    send,
    sendRequest,
    nextEvent,
    waitForResponse,
    waitForOptionalResponse,
    fatalError,
    setSessionId(id: string) {
      activeSessionId = id;
    },
    markReady() {
      ready = true;
      startupTimer.clear();
    },
    setTurnInFlight(active: boolean) {
      turnInFlight = active;
      if (active) lastStdoutAt = hostSleep.awake(); // idle time between prompts is not silence
    },
    setFenceToolInFlight(active: boolean) {
      fenceToolInFlight = active;
      if (!active) lastStdoutAt = hostSleep.awake();
    },
    sampleNow() {
      proc.sampleNow?.();
    },
    dispose() {
      startupTimer.clear();
      silenceWatchdog.clear();
      unsubscribeAbort();
      if (!closed) {
        try {
          proc.stdin.end();
        } catch {
          /* best-effort */
        }
      }
      // Also after a stdin error, which closes the transport but not the child.
      if (!exited && !killTimer) killProcess();
      if (killTimer && exited) clearTimeout(killTimer);
      proc.stop?.();
    },
  };
}
