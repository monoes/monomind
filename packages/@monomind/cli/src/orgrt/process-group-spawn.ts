// packages/@monomind/cli/src/orgrt/process-group-spawn.ts
/**
 * Coder mode on every runtime: the process-group spawn/kill helper every
 * subprocess runner uses, so `--access full` gets the same cancel semantics
 * and `background_pids` report as the Claude runner (#359) on any runtime.
 *
 * SIGNATURE (for runner authors):
 *
 *   spawnRunnerProcess(
 *     command: string,               // e.g. from maskedCommand(...)[0]
 *     argv: string[],                // e.g. from maskedCommand(...)[1]
 *     options: SpawnOptions,         // cwd, env, stdio — as today
 *     args: Pick<AgentRunArgs, 'access' | 'onProcessSpawned'>,
 *   ): RunnerProcess
 *
 *   interface RunnerProcess {
 *     child: ChildProcess;             // use exactly like spawn()'s return
 *     target: { kill(signal?) };      // pass to killOnAbort / your kill ladder
 *     sampleNow(): void;              // optional: call at tool start/end
 *     stop(): void;                   // call once in the turn's finally
 *   }
 *
 * Adoption is a drop-in for the usual runner shape:
 *
 *   const proc = spawnRunnerProcess(...maskedCommand(args.authorityMask, bin, cliArgs),
 *     { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }, args);
 *   const child = proc.child;
 *   const killChild = () => { proc.target.kill('SIGTERM'); ... proc.target.kill('SIGKILL') };
 *   const unsubscribeAbort = killOnAbort(args.signal, proc.target, KILL_GRACE_MS);
 *   try { ... } finally { unsubscribeAbort(); proc.stop(); }
 *
 * `access: 'full'`: the child becomes the leader of its own process group
 * (`detached: true` on POSIX), inherits a fresh `MONOMIND_EXEC_TREE` marker
 * (process-tree-marker.ts), and is tracked by `trackDescendants`
 * (process-tree.ts) from spawn on; `target.kill` signals the whole tracked
 * tree, and `args.onProcessSpawned` receives the pid plus the survivor
 * lookup agent-exec.ts reports as `background_pids`.
 *
 * Any other access: a plain `spawn()` — byte-identical to what the runners
 * did before — and `target` is the child itself. The org runtime's scoped
 * sessions keep their child in monomind's own group, so a Ctrl-C on the
 * daemon still reaches them.
 */

import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AgentRunArgs } from './agent-runner-types.js';
import { type DescendantTracker, trackDescendants } from './process-tree.js';
import { EXEC_TREE_ENV } from './process-tree-marker.js';
import { resolveWindowsShim } from './windows-shim.js';

export interface RunnerProcess {
  child: ChildProcess;
  /** Kill target: the whole tracked tree (full access) or the child alone. */
  target: { kill(signal?: NodeJS.Signals): void };
  /** Take an extra tree sample now (full access only; no-op otherwise). */
  sampleNow(): void;
  /** Stop periodic sampling. Idempotent; `target.kill` keeps working. */
  stop(): void;
}

/** How long after `child` emits `'exit'` AND all buffered data has been taken
 *  by the consumer before we detach the runner-facing proxy stream and drain
 *  the underlying OS pipe quietly so surviving background jobs never get SIGPIPE. */
const EXIT_PIPE_IDLE_MS = 250;

interface PipeHandle extends NodeJS.ReadableStream {
  pause(): this;
  resume(): this;
  isPaused(): boolean;
  readonly readableLength: number;
  _handle?: { unref?: () => void };
}

function isRealPipe(stream: unknown): stream is PipeHandle {
  if (!stream || typeof stream !== 'object') return false;
  const s = stream as Record<string, unknown>;
  return (
    typeof s.on === 'function' &&
    typeof s.pause === 'function' &&
    typeof s.resume === 'function' &&
    typeof s.isPaused === 'function' &&
    typeof s.readableLength === 'number'
  );
}

/**
 * Decouple `child.stdout` and `child.stderr` from the OS pipes after the direct
 * child exits:
 *  - Never closes or destroys an OS pipe while data may still arrive or while a
 *    slow consumer has unread buffered bytes.
 *  - Once the child has exited, the consumer has taken all buffered data, and
 *    nothing new arrived for `EXIT_PIPE_IDLE_MS`, ends the runner-facing proxy
 *    stream and emits `'close'` while leaving the OS pipe open, unref'd, and
 *    quietly drained so background jobs never receive SIGPIPE.
 */
function attachExitPipeGuard(child: ChildProcess): void {
  if (typeof child.once !== 'function' || typeof child.emit !== 'function') return;

  let childExited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let closeEmitted = false;

  const origEmit = child.emit.bind(child);
  child.emit = ((ev: string | symbol, ...args: unknown[]) => {
    if (ev === 'close') {
      if (closeEmitted) return false;
      closeEmitted = true;
    }
    return origEmit(ev, ...args);
  }) as typeof child.emit;

  const tracked: Array<{ isDone: () => boolean; onChildExit: () => void }> = [];

  const maybeEmitClose = () => {
    if (!childExited || closeEmitted) return;
    if (tracked.every((t) => t.isDone())) {
      child.emit('close', exitCode, exitSignal);
    }
  };

  const wrapStream = (prop: 'stdout' | 'stderr') => {
    const raw = child[prop];
    if (!isRealPipe(raw)) return;
    const proxy = new PassThrough();
    Object.defineProperty(child, prop, { value: proxy, configurable: true, writable: true });

    let backpressured = false;
    let rawEnded = false;
    let done = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const quietDrain = () => {
      raw.resume();
      raw._handle?.unref?.();
    };

    const markDone = () => {
      if (done) return;
      done = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      maybeEmitClose();
    };

    const hasConsumer = (): boolean =>
      prop === 'stdout' ||
      proxy.readableFlowing !== null ||
      proxy.listenerCount('data') > 0 ||
      proxy.listenerCount('readable') > 0;

    const hasBufferedForConsumer = (): boolean => {
      // For stdout always wait for the consumer to read every byte; for stderr
      // wait whenever anything is listening/reading it.
      if (!hasConsumer()) return false;
      return backpressured || raw.readableLength > 0 || raw.isPaused() || proxy.readableLength > 0;
    };

    const detachQuietly = () => {
      idleTimer = undefined;
      if (done) return;
      if (hasBufferedForConsumer()) {
        scheduleCheck();
        return;
      }
      quietDrain();
      proxy.end();
      markDone();
    };

    const scheduleCheck = () => {
      if (done || !childExited) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(detachQuietly, EXIT_PIPE_IDLE_MS);
      idleTimer.unref?.();
    };

    raw.on('data', (chunk: Buffer) => {
      if (done) return; // quietly discard late background-job output without SIGPIPE
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (!proxy.write(chunk)) {
        backpressured = true;
        raw.pause();
      } else if (childExited) {
        scheduleCheck();
      }
    });
    raw.on('end', () => {
      rawEnded = true;
      if (!done) {
        proxy.end();
        markDone();
      }
    });
    raw.on('error', () => {
      rawEnded = true;
      if (!done) {
        proxy.end();
        markDone();
      }
    });
    raw.on('close', () => {
      rawEnded = true;
      if (!done) {
        proxy.end();
        markDone();
      }
    });
    proxy.on('drain', () => {
      backpressured = false;
      if (!done && !rawEnded) raw.resume();
      if (childExited && !done) scheduleCheck();
    });
    proxy.on('close', () => {
      if (!done) {
        quietDrain();
        markDone();
      }
    });

    tracked.push({ isDone: () => done, onChildExit: scheduleCheck });
  };

  wrapStream('stdout');
  wrapStream('stderr');

  child.once('exit', (code, signal) => {
    childExited = true;
    exitCode = code;
    exitSignal = signal;
    for (const t of tracked) t.onChildExit();
    process.nextTick(maybeEmitClose);
  });
}

export function spawnRunnerProcess(
  command: string,
  argv: string[],
  options: SpawnOptions,
  args: Pick<AgentRunArgs, 'access' | 'onProcessSpawned'>,
  plat: NodeJS.Platform = process.platform,
): RunnerProcess {
  if (plat === 'win32') {
    ({ command, args: argv } = resolveWindowsShim(command, argv, basename(command)));
  }
  if (args.access !== 'full') {
    const child = spawn(command, argv, options);
    attachExitPipeGuard(child);
    return {
      child,
      target: {
        kill: (signal) => {
          try {
            child.kill(signal);
          } catch {
            /* already gone */
          }
        },
      },
      sampleNow: () => {},
      stop: () => {},
    };
  }

  const treeToken = randomUUID();
  const child = spawn(command, argv, {
    ...options,
    env: { ...(options.env ?? process.env), [EXEC_TREE_ENV]: treeToken },
    detached: plat !== 'win32',
  });
  attachExitPipeGuard(child);
  let tracker: DescendantTracker | undefined;
  if (typeof child.pid === 'number') {
    tracker = trackDescendants(child.pid, { marker: treeToken, plat });
    const t = tracker;
    args.onProcessSpawned?.({
      pid: child.pid,
      ...(plat !== 'win32' ? { pgid: child.pid } : {}),
      execTree: treeToken,
      getBackgroundSurvivors: () => t.liveMembers(),
    });
  }
  return {
    child,
    target: {
      kill: (signal) => {
        if (tracker) {
          tracker.signal(signal ?? 'SIGTERM');
          return;
        }
        try {
          child.kill(signal);
        } catch {
          /* already gone */
        }
      },
    },
    sampleNow: () => tracker?.sampleNow(),
    stop: () => tracker?.stop(),
  };
}
