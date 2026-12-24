// packages/@monomind/cli/src/orgrt/agent-serve.ts
/**
 * `agent serve`: many `agent exec` turns in one Node process, over stdio only
 * (doc/agent-serve-protocol.md). A turn frame carries the flags `agent exec`
 * takes; its events are exec's, each tagged with `turn`. Claude turns that
 * name a `conversation` may also keep their CLI process (agent-serve-warm.ts).
 *
 * Nothing here logs a frame: prompts, env values and tool results stay out of
 * stderr and out of error messages.
 */

import { isAbsolute } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { execCommand, runExec } from '../commands/agent-exec.js';
import { CommandParser } from '../parser.js';
import { AGENT_PROTOCOL_CAPABILITIES } from '../protocol-capabilities.js';
import type { AgentExecOptions } from './agent-exec-options.js';
import type { AgentRunner } from './agent-runner-types.js';
import { type WarmPool, type WarmTurn, warmKey } from './agent-serve-warm.js';
import { resolveExecRunner } from './runner-registry.js';
import { VercelClientPool } from './vercel-client-pool.js';

type Frame = Record<string, unknown>;

export interface ServeOptions {
  input: Readable;
  write: (frame: Frame) => void;
  version: string;
  pool: WarmPool;
  /** #929 gap 2: cached Vercel SDK modules & provider clients (isolated by key/profile). */
  vercelClients?: VercelClientPool;
  maxConcurrent: number;
  /** Test seam: the runner for a runtime (default: the real one). */
  runner?: (runtime: string) => Promise<AgentRunner | null>;
  /** Aborted on SIGINT/SIGTERM: cancel every turn and return. */
  signal?: AbortSignal;
}

/** One frame may not grow the buffer without bound. */
const MAX_FRAME_BYTES = 10 * 1024 * 1024;
/** How long shutdown waits for cancelled turns. */
const SHUTDOWN_GRACE_MS = 10_000;

interface Running {
  input: PassThrough;
  profile: string;
  conversation: string;
  /** Set by a `close` frame: the turn's CLI is not kept. */
  closed: boolean;
  done: Promise<void>;
}

const isStringRecord = (v: unknown): v is Record<string, string> =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.values(v).every((x) => typeof x === 'string');

/** A turn's `args` as exec's flags, or why they are refused. */
function parseTurn(frame: Frame): { flags: Record<string, unknown> } | { error: string } {
  const args = frame.args;
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))
    return { error: '"args" must be an array of strings (the flags of agent exec)' };
  const parser = new CommandParser();
  parser.registerCommand({ name: 'agent', description: 'agent', subcommands: [execCommand] });
  const { flags } = parser.parse(['agent', 'exec', ...(args as string[])]);
  const invalid = parser.validateFlags(flags, execCommand);
  if (invalid.length) return { error: invalid.join('; ') };
  const record = flags as Record<string, unknown>;
  if (record['claude-path'] !== undefined)
    return { error: '--claude-path is set on the agent serve command line, not per turn' };
  if (record.env !== undefined) return { error: 'pass variables in the "env" object, not --env' };
  if (typeof record.cwd !== 'string' || !isAbsolute(record.cwd))
    return { error: 'every turn needs an absolute --cwd' };
  if (frame.prompt !== undefined) {
    if (typeof frame.prompt !== 'string' || !frame.prompt)
      return { error: '"prompt" must be a non-empty string' };
    if (record.prompt !== undefined || record['prompt-file'] !== undefined)
      return { error: 'give "prompt" once: the field, --prompt or --prompt-file' };
    record.prompt = frame.prompt;
  }
  if (frame.env !== undefined && !isStringRecord(frame.env))
    return { error: '"env" must be an object of strings' };
  return { flags: record };
}

/** Serve until `input` ends (or `signal` aborts). Resolves to the exit code:
 *  0, or 1 when a frame outgrew MAX_FRAME_BYTES. */
export async function runAgentServe(opts: ServeOptions): Promise<number> {
  let shuttingDown = false;
  let exitCode = 0;
  const turns = new Map<string, Running>();
  const resolveRunner = opts.runner ?? resolveExecRunner;
  const vercelClients = opts.vercelClients ?? new VercelClientPool();

  const reject = (turn: string, code: string, message: string, exitCode: number): void => {
    opts.write({ v: 1, type: 'error', code, fatal: true, message, turn });
    opts.write({ v: 1, type: 'done', exit_code: exitCode, turn });
  };

  const start = (id: string, frame: Frame): void => {
    const parsed = parseTurn(frame);
    if ('error' in parsed) {
      reject(id, 'bad-request', parsed.error, 2);
      return;
    }
    if (turns.size >= opts.maxConcurrent) {
      reject(id, 'busy', `${opts.maxConcurrent} turns are already running`, 1);
      return;
    }
    const running: Running = {
      input: new PassThrough(),
      profile: typeof frame.profile === 'string' ? frame.profile : '',
      conversation: typeof frame.conversation === 'string' ? frame.conversation : '',
      closed: false,
      done: Promise.resolve(),
    };
    turns.set(id, running);
    running.done = runTurn(id, running, parsed.flags, frame.env as Record<string, string>);
  };

  const runTurn = async (
    id: string,
    running: Running,
    flags: Record<string, unknown>,
    env: Record<string, string> | undefined,
  ): Promise<void> => {
    let done = false;
    const emit = (ev: Frame): void => {
      if (done) return;
      done = ev.type === 'done';
      // Free the id first: the caller may reuse it as soon as it reads `done`.
      if (done) turns.delete(id);
      opts.write({ ...ev, turn: id });
    };
    let usage: string | undefined;
    try {
      const ctx = { args: [], flags: { ...flags, _: [] }, cwd: flags.cwd as string };
      const runtime = String(flags.runtime ?? '');
      const runner = await resolveRunner(runtime);
      const code = await runExec(
        { ...ctx, interactive: false },
        { emit, stdin: running.input, stdioFrames: true },
        { off: true },
        {
          usage: (message) => {
            usage = message;
          },
          prepare: (built: AgentExecOptions) => {
            const full: AgentExecOptions = { ...built, env: { ...built.env, ...env } };
            if (!runner) return { env: full.env };
            if (full.runtime === 'vercel') {
              return {
                env: full.env,
                runnerOverride: runner,
                vercelClientPool: vercelClients,
                serveProfile: running.profile || undefined,
                serveConversation: running.conversation || undefined,
              };
            }
            // Only claude can keep its CLI, and only for a named conversation.
            if (full.runtime !== 'claude' || !running.conversation)
              return { env: full.env, runnerOverride: runner };
            const warm: WarmTurn = {
              key: warmKey(full, running.profile, running.conversation),
              resume: full.resume,
              profile: running.profile,
              conversation: running.conversation,
              closed: () => running.closed,
            };
            return { env: full.env, runnerOverride: opts.pool.runner(runner, warm) };
          },
        },
      );
      if (usage !== undefined) {
        emit({ v: 1, type: 'error', code: 'bad-request', fatal: true, message: usage });
        emit({ v: 1, type: 'done', exit_code: code });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      emit({ v: 1, type: 'error', code: 'runner-error', fatal: true, message });
    } finally {
      emit({ v: 1, type: 'done', exit_code: 1 }); // no-op after the turn's own
    }
  };

  const handle = (line: string): void => {
    let frame: Frame;
    try {
      frame = JSON.parse(line) as Frame;
      if (!frame || typeof frame !== 'object') throw new Error('not an object');
    } catch {
      opts.write({
        v: 1,
        type: 'error',
        code: 'bad-frame',
        fatal: false,
        message: 'unparseable frame',
      });
      return;
    }
    const id = typeof frame.turn === 'string' ? frame.turn : '';
    if (shuttingDown) {
      const message = 'the server is shutting down: no new frames are accepted';
      if (frame.type === 'turn' && id) reject(id, 'shutting-down', message, 1);
      else
        opts.write({
          v: 1,
          type: 'error',
          code: 'shutting-down',
          fatal: true,
          message,
          ...(id ? { turn: id } : {}),
        });
      return;
    }
    const bad = (message: string): void =>
      opts.write({
        v: 1,
        type: 'error',
        code: 'bad-frame',
        fatal: false,
        message,
        ...(id ? { turn: id } : {}),
      });
    if (frame.type === 'close') {
      const filter = {
        ...(typeof frame.profile === 'string' ? { profile: frame.profile } : {}),
        ...(typeof frame.conversation === 'string' ? { conversation: frame.conversation } : {}),
      };
      for (const t of turns.values()) {
        if (filter.profile !== undefined && t.profile !== filter.profile) continue;
        if (filter.conversation !== undefined && t.conversation !== filter.conversation) continue;
        t.closed = true;
      }
      opts.pool.close(filter);
      if (filter.conversation === undefined) vercelClients.close(filter.profile);
      return;
    }
    if (!id) {
      bad('the frame needs a "turn" string');
      return;
    }
    if (frame.type === 'turn') {
      if (turns.has(id)) bad('a turn with this id is still running');
      else start(id, frame);
      return;
    }
    if (frame.type === 'cancel') {
      // A cancel that crosses the turn's `done` is not an error.
      turns.get(id)?.input.write('{"type":"cancel"}\n');
      return;
    }
    if (frame.type === 'tool_result') {
      const { turn: _turn, ...rest } = frame;
      const target = turns.get(id);
      if (target) target.input.write(`${JSON.stringify(rest)}\n`);
      else bad('tool_result for a turn that is not running');
      return;
    }
    bad('unrecognized frame type');
  };

  opts.write({
    v: 1,
    type: 'ready',
    version: opts.version,
    capabilities: AGENT_PROTOCOL_CAPABILITIES,
    pid: process.pid,
    max_concurrent: opts.maxConcurrent,
  });

  await new Promise<void>((resolve) => {
    let buffer = '';
    opts.input.setEncoding('utf8');
    const stop = (): void => {
      shuttingDown = true;
      resolve();
    };
    opts.input.on('data', (chunk: string) => {
      // After shutdown starts, `handle` still answers what arrives.
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) handle(line);
      }
      if (buffer.length > MAX_FRAME_BYTES) {
        if (!shuttingDown) {
          exitCode = 1;
          opts.write({
            v: 1,
            type: 'error',
            code: 'frame-too-large',
            fatal: true,
            message: `a frame is larger than ${MAX_FRAME_BYTES} bytes: shutting down`,
          });
        }
        stop();
        buffer = '';
      }
    });
    opts.input.on('end', stop);
    opts.input.on('error', stop);
    opts.signal?.addEventListener('abort', stop, { once: true });
  });

  // The caller is gone: cancel what runs, then end every kept process.
  for (const t of turns.values()) t.input.write('{"type":"cancel"}\n');
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all([...turns.values()].map((t) => t.done)),
    new Promise<void>((r) => {
      timer = setTimeout(r, SHUTDOWN_GRACE_MS);
    }),
  ]);
  clearTimeout(timer);
  vercelClients.clear();
  await opts.pool.shutdown();
  return exitCode;
}
