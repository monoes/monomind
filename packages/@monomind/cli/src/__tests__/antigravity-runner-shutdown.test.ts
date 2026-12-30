/**
 * Real-subprocess regression tests for #948:
 * - When `agy` prints a `result` event and then hangs at shutdown (ignoring
 *   SIGTERM and keeping stdout open), `AntigravityAgentRunner` must finish on
 *   the `result` event, deliver the answer, and SIGTERM -> SIGKILL the child
 *   within a few seconds, leaving no process behind.
 * - When the caller's timeout fires (`runAgentExec` `--timeout`), SIGKILL must
 *   reach a SIGTERM-ignoring `agy` child before `runAgentExec` returns.
 */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAgentExec } from '../orgrt/agent-exec.js';
import type { AgentMessage } from '../orgrt/agent-runner.js';
import { AntigravityAgentRunner } from '../orgrt/antigravity-runner.js';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('#948 AntigravityAgentRunner real-subprocess shutdown & timeout kill', () => {
  let dir: string;
  const spawnedPids: number[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'monomind-948-'));
  });

  afterEach(() => {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.pid')) continue;
      const pid = Number(readFileSync(join(dir, file), 'utf8').trim());
      if (Number.isFinite(pid) && pid > 0) spawnedPids.push(pid);
    }
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    spawnedPids.length = 0;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Create an executable fake `agy` script that records its PID and runs `body`. */
  function writeFakeAgy(name: string, body: string): { bin: string; pidFile: string } {
    const pidFile = join(dir, `${name}.pid`);
    const bin = join(dir, name);
    const script = [
      `#!${process.execPath}`,
      `import { writeFileSync } from 'node:fs';`,
      `process.on('SIGTERM', () => { /* intentionally ignore SIGTERM */ });`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      body,
    ].join('\n');
    writeFileSync(bin, `${script}\n`, { mode: 0o755 });
    chmodSync(bin, 0o755);
    return { bin, pidFile };
  }

  function readPid(pidFile: string): number {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    if (Number.isFinite(pid) && pid > 0) spawnedPids.push(pid);
    return pid;
  }

  it('returns the answer within a few seconds and kills the child when fake agy prints result then ignores SIGTERM and never exits', async () => {
    const { bin, pidFile } = writeFakeAgy(
      'fake-agy-hang-after-result.mjs',
      `
const CID = 'conv-948-hang';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ event: 'init', conversation_id: CID, init: {} });
emit({
  event: 'step_update',
  step_update: {
    conversation_id: CID,
    step_index: 1,
    step_type: 'agent_response',
    state: 'DONE',
    text_delta: 'answer before hang',
  },
});
emit({
  event: 'result',
  result: {
    conversation_id: CID,
    status: 'SUCCESS',
    response: 'answer before hang',
    usage: { input_tokens: 12, output_tokens: 4 },
  },
});
// Keep stdout open and stay alive forever, ignoring SIGTERM.
setInterval(() => {}, 60_000);
`,
    );

    const runner = new AntigravityAgentRunner(bin);
    const start = Date.now();
    const msgs: AgentMessage[] = [];
    for await (const m of runner.run({
      tools: [],
      prompt: (async function* () {
        yield 'hello';
      })(),
      systemPrompt: 'sys',
      cwd: dir,
      env: {},
      maxTurns: 3,
    })) {
      msgs.push(m);
    }
    const elapsedMs = Date.now() - start;

    const pid = readPid(pidFile);
    expect(elapsedMs).toBeLessThan(8_000);
    expect(msgs.some((m) => m.type === 'assistant' && m.text === 'answer before hang')).toBe(true);
    expect(msgs.at(-1)).toMatchObject({
      type: 'result',
      subtype: 'success',
      session_id: 'conv-948-hang',
    });
    expect(isAlive(pid)).toBe(false);
  }, 10_000);

  async function runToEnd(bin: string): Promise<AgentMessage[]> {
    const msgs: AgentMessage[] = [];
    for await (const m of new AntigravityAgentRunner(bin).run({
      tools: [],
      prompt: (async function* () {
        yield 'hello';
      })(),
      systemPrompt: 'sys',
      cwd: dir,
      env: {},
      maxTurns: 3,
    })) {
      msgs.push(m);
    }
    return msgs;
  }

  const RESULT_LINE = `process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'done' } }) + '\\n');`;

  it('keeps a SUCCESS answer when agy writes after the result and dies of the closed pipe', async () => {
    const { bin, pidFile } = writeFakeAgy(
      'fake-agy-late-write.mjs',
      `
${RESULT_LINE}
setTimeout(() => process.stdout.write('shutting down\\n', () => process.exit(3)), 200);
`,
    );
    const msgs = await runToEnd(bin);
    expect(msgs.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
    expect(isAlive(readPid(pidFile))).toBe(false);
  }, 10_000);

  it('fails the turn when agy exits 0 without a result: the text is cut off (#952)', async () => {
    const { bin } = writeFakeAgy(
      'fake-agy-no-result.mjs',
      `
const step_update = { step_index: 1, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'half' };
process.stdout.write(JSON.stringify({ event: 'step_update', step_update }) + '\\n');
`,
    );
    await expect(runToEnd(bin)).rejects.toThrow(/without a result/);
  }, 10_000);

  it('does not wait on a grandchild that keeps the pipes open after agy exits', async () => {
    const holderPid = join(dir, 'holder.pid');
    const { bin } = writeFakeAgy(
      'fake-agy-grandchild.mjs',
      `
const { spawn } = await import('node:child_process');
const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
  stdio: ['ignore', 'inherit', 'inherit'],
  detached: true,
});
writeFileSync(${JSON.stringify(holderPid)}, String(holder.pid));
holder.unref();
${RESULT_LINE}
`,
    );
    const msgs = await runToEnd(bin);
    expect(msgs.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
  }, 10_000);

  it('finishes promptly when agy exits 0 after result leaving a background job that keeps only stdout open', async () => {
    const bgPidFile = join(dir, 'bg-stdout.pid');
    const { bin } = writeFakeAgy(
      'fake-agy-bg-stdout-only.mjs',
      `
const { spawn } = await import('node:child_process');
// Background job inherits stdout only (stderr redirected to ignore, like \`sleep 20 2>/dev/null &\`).
const bg = spawn('sh', ['-c', 'sleep 20 2>/dev/null & echo $! > ' + ${JSON.stringify(bgPidFile)}], {
  stdio: ['ignore', 'inherit', 'ignore'],
});
await new Promise((r) => bg.on('exit', r));
${RESULT_LINE}
// Delay exit briefly so the stdout proxy is destroyed on result while stderr ends before exit.
setTimeout(() => process.exit(0), 100);
`,
    );
    const start = Date.now();
    const msgs = await Promise.race([
      runToEnd(bin),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error('hung waiting on close after background stdout job')), 4000),
      ),
    ]);
    expect(Date.now() - start).toBeLessThan(4000);
    expect(msgs.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
  }, 10_000);

  it('finishes promptly when a SIGTERM-ignoring agy also has a background job holding pipes open', async () => {
    const bgPidFile = join(dir, 'bg-sigterm-ignore.pid');
    const { bin, pidFile } = writeFakeAgy(
      'fake-agy-sigterm-ignore-bg.mjs',
      `
const { spawn } = await import('node:child_process');
const bg = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 45000)'], {
  stdio: ['ignore', 'inherit', 'inherit'],
  detached: true,
});
writeFileSync(${JSON.stringify(bgPidFile)}, String(bg.pid));
bg.unref();
${RESULT_LINE}
// Ignore SIGTERM and never exit; the runner's SIGKILL path destroys both proxies before 'exit'.
setInterval(() => {}, 60_000);
`,
    );
    const start = Date.now();
    const msgs = await Promise.race([
      runToEnd(bin),
      new Promise<never>((_, rej) =>
        setTimeout(
          () => rej(new Error('hung waiting on close after SIGKILL destroyed proxies')),
          9000,
        ),
      ),
    ]);
    expect(Date.now() - start).toBeLessThan(9000);
    expect(msgs.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
    expect(isAlive(readPid(pidFile))).toBe(false);
  }, 12_000);

  it('delivers SIGKILL to a SIGTERM-ignoring child when the caller timeout fires in runAgentExec', async () => {
    const { bin, pidFile } = writeFakeAgy(
      'fake-agy-hang-no-result.mjs',
      `
const CID = 'conv-948-timeout';
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: CID, init: {} }) + '\\n');
// Never emit result, keep stdout open, ignore SIGTERM.
setInterval(() => {}, 60_000);
`,
    );

    const events: Record<string, unknown>[] = [];
    const start = Date.now();
    const exitCode = await runAgentExec({
      runtime: 'antigravity',
      runnerOverride: new AntigravityAgentRunner(bin),
      prompt: 'hello',
      cwd: dir,
      env: {},
      maxTurns: 3,
      // Give the fake Node ESM child enough time to boot, ignore SIGTERM, and
      // write pidFile before the caller timeout fires; 1500ms + 2000ms
      // KILL_GRACE_MS stays well below elapsedMs < 6_000 and the 10s timeout.
      timeoutMs: 1_500,
      toolTimeoutMs: 60_000,
      emit: (ev) => events.push(ev),
    });
    const elapsedMs = Date.now() - start;

    const pid = readPid(pidFile);
    expect(exitCode).toBe(124);
    expect(events.some((e) => e.type === 'error' && e.code === 'timeout')).toBe(true);
    expect(elapsedMs).toBeLessThan(6_000);
    expect(isAlive(pid)).toBe(false);
  }, 10_000);

  // #949 confined read-only runs get a temp cwd holding the deny-all hook; it
  // must go away on the #948 kill paths too, not only on a clean turn.
  describe('confined workspace cleanup', () => {
    /** A fake agy that records its cwd and whether the hook was there, then hangs. */
    function hangingAgy(name: string): { bin: string; pidFile: string; seenFile: string } {
      const seenFile = join(dir, `${name}.cwd.json`);
      const fake = writeFakeAgy(
        name,
        `
const { existsSync, renameSync } = await import('node:fs');
const seen = { cwd: process.cwd(), hook: existsSync('.agents/hooks.json') };
writeFileSync(${JSON.stringify(`${seenFile}.tmp`)}, JSON.stringify(seen));
renameSync(${JSON.stringify(`${seenFile}.tmp`)}, ${JSON.stringify(seenFile)});
setInterval(() => {}, 60_000);
`,
      );
      return { ...fake, seenFile };
    }

    function start(bin: string, signal?: AbortSignal): AsyncIterator<AgentMessage> {
      return new AntigravityAgentRunner(bin)
        .run({
          tools: [],
          prompt: (async function* () {
            yield 'hello';
          })(),
          systemPrompt: 'sys',
          cwd: dir,
          env: {},
          maxTurns: 3,
          sandbox: 'read-only',
          signal,
        })
        [Symbol.asyncIterator]();
    }

    async function waitForFile(file: string): Promise<{ cwd: string; hook: boolean }> {
      while (!existsSync(file)) await new Promise((r) => setTimeout(r, 20));
      return JSON.parse(readFileSync(file, 'utf8'));
    }

    it('removes it after an abandoned stream has killed a SIGTERM-ignoring agy', async () => {
      const { bin, pidFile, seenFile } = hangingAgy('fake-agy-abandoned.mjs');
      const it = start(bin);
      await it.next(); // spawn-time liveness ping
      const seen = await waitForFile(seenFile);
      expect(seen.hook).toBe(true);
      expect(existsSync(seen.cwd)).toBe(true);
      await it.return?.();
      expect(isAlive(readPid(pidFile))).toBe(false);
      expect(existsSync(seen.cwd)).toBe(false);
    }, 20_000);

    it('removes it when an abort kills a SIGTERM-ignoring agy', async () => {
      const { bin, pidFile, seenFile } = hangingAgy('fake-agy-aborted.mjs');
      const abort = new AbortController();
      const it = start(bin, abort.signal);
      await it.next();
      const seen = await waitForFile(seenFile);
      const drained = (async () => {
        while (!(await it.next()).done);
      })();
      abort.abort();
      await expect(drained).rejects.toThrow(/agy failed/);
      expect(isAlive(readPid(pidFile))).toBe(false);
      expect(existsSync(seen.cwd)).toBe(false);
    }, 20_000);

    it('fails closed: agy is never spawned when the workspace cannot be created', async () => {
      const { bin, pidFile } = hangingAgy('fake-agy-unconfinable.mjs');
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = join(dir, 'missing');
      try {
        await expect(start(bin).next()).rejects.toThrow(/AntigravityAgentRunner|ENOENT/);
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
      }
      await new Promise((r) => setTimeout(r, 500));
      expect(existsSync(pidFile)).toBe(false);
    }, 10_000);
  });
});
