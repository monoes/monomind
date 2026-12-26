/**
 * One-shot silence timers across host sleep. macOS timers come due during a
 * sleep and fire at wake: modelled by a Date that jumps (`sleep`) while the
 * fake timer clock then runs on without it.
 */
import * as cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AntigravityAgentRunner } from '../../src/orgrt/antigravity-runner.js';
import { POST_STEP_IDLE_MS } from '../../src/orgrt/antigravity-runner-stream.js';
import { PiRpcAgentRunner } from '../../src/orgrt/pi-rpc-runner.js';
import { openSessionStream } from '../../src/orgrt/session-stream.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

let offset = 0;
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  const realNow = Date.now();
  offset = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow + offset);
  // As on macOS: the monotonic clock runs through the sleep too.
  vi.spyOn(performance, 'now').mockImplementation(() => offset);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The host sleeps: the wall clock moves and no timer runs. */
const sleep = (ms: number): void => {
  offset += ms;
};
/** The host is awake: the wall clock and the timers move together. */
async function awake(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 5_000) {
    const step = Math.min(5_000, left);
    offset += step;
    await vi.advanceTimersByTimeAsync(step);
  }
}
/** At wake every timer that came due during the sleep fires, with no awake time passed. */
const overdueTimersFire = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('session-stream silent-stream timer', () => {
  it('does not abort for the time slept, and still aborts a stream silent after wake', async () => {
    const abort = new AbortController();
    const never = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<any>>(() => {}),
        return: async () => ({ done: true as const, value: undefined }),
      }),
    };
    const opened = openSessionStream(
      { org: 'o', role: { id: 'r' }, bus: { emit: () => {} }, silentSessionMs: 240_000 } as any,
      never,
      abort,
    );
    opened.catch(() => {});
    await awake(60_000);
    sleep(900_000);
    await overdueTimersFire(200_000);
    expect(abort.signal.aborted).toBe(false);
    await awake(200_000);
    expect(abort.signal.aborted).toBe(true);
    await expect(opened).rejects.toThrow(/silent for 240s/);
  });
});

describe('agy post-step idle timer', () => {
  it('does not kill a turn for the time slept, and still kills it when silent after wake', async () => {
    const child = new EventEmitter() as any;
    child.exitCode = null;
    child.signalCode = null;
    child.stderr = new EventEmitter();
    let end = (): void => {};
    const blocked = new Promise<void>((r) => {
      end = r;
    });
    child.stdout = new EventEmitter();
    child.stdout[Symbol.asyncIterator] = async function* () {
      const step = { step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'a' };
      yield Buffer.from(`${JSON.stringify({ event: 'step_update', step_update: step })}\n`);
      await blocked;
    };
    child.kill = vi.fn(() => {
      end();
      child.signalCode = 'SIGTERM';
      child.emit('close', null);
      return true;
    });
    vi.mocked(cp.spawn).mockReturnValue(child);

    const gen = new AntigravityAgentRunner('/usr/local/bin/agy')
      .run({
        tools: [],
        prompt: (async function* () {
          yield 'do work';
        })(),
        systemPrompt: 'role',
        cwd: process.cwd(),
        env: {},
        maxTurns: 5,
      } as any)
      [Symbol.asyncIterator]();
    await gen.next(); // liveness
    await gen.next(); // the finished step's text
    const pending = gen.next();
    pending.catch(() => {});

    await awake(30_000);
    sleep(900_000);
    await overdueTimersFire(POST_STEP_IDLE_MS);
    expect(child.kill).not.toHaveBeenCalled();
    await awake(POST_STEP_IDLE_MS);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    await expect(pending).rejects.toThrow(/after the last step finished/);
  });
});

describe('pi-rpc rolling silence watchdog (awakeInterval)', () => {
  it('does not kill a session for the time slept, and still kills it when silent after wake', async () => {
    let emit = (_line: Buffer): void => {};
    const proc = {
      stdin: { write: () => {}, on: () => {} },
      stdout: { on: (_event: string, cb: (b: Buffer) => void) => (emit = cb) },
      stderr: { on: () => {} },
      on: () => {},
      kill: vi.fn(),
    };
    const run = new PiRpcAgentRunner('pi', () => proc as any).run({
      tools: [],
      prompt: (async function* () {
        yield 'hello';
      })(),
      systemPrompt: 'role',
      cwd: process.cwd(),
      env: {},
      maxTurns: 5,
    } as any);
    const pending = run[Symbol.asyncIterator]().next();
    pending.catch(() => {});
    await awake(5_000);
    emit(Buffer.from('{"type":"agent_start"}\n'));
    sleep(3 * 3_600_000);
    await overdueTimersFire(60_000);
    expect(proc.kill).not.toHaveBeenCalled();
    await awake(11 * 60_000);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
  });
});
