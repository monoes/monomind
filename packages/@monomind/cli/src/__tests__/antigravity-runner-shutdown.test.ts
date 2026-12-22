/**
 * Real-subprocess regression tests for #948:
 * - When `agy` prints a `result` event and then hangs at shutdown (ignoring
 *   SIGTERM and keeping stdout open), `AntigravityAgentRunner` must finish on
 *   the `result` event, deliver the answer, and SIGTERM -> SIGKILL the child
 *   within a few seconds, leaving no process behind.
 * - When the caller's timeout fires (`runAgentExec` `--timeout`), SIGKILL must
 *   reach a SIGTERM-ignoring `agy` child before `runAgentExec` returns.
 */
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `process.on('SIGTERM', () => { /* intentionally ignore SIGTERM */ });`,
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
      timeoutMs: 300,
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
});
