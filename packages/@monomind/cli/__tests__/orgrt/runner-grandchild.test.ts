/**
 * Real-subprocess regression tests for:
 *  - child exit when a grandchild keeps stdout/stderr open (both scoped and
 *    full-access modes): the turn must finish instead of hanging on the pipe,
 *    and intentional background jobs must NOT be killed.
 *  - Codex exiting 0 with no JSONL events: must fail rather than silently
 *    succeeding with empty output.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpAgentRunner } from '../../src/orgrt/acp-runner.js';
import type { AcpRunArgs } from '../../src/orgrt/acp-types.js';
import type { AgentMessage, AgentRunArgs } from '../../src/orgrt/agent-runner.js';
import { CodexAgentRunner } from '../../src/orgrt/codex-runner.js';
import { KimiCodeAgentRunner } from '../../src/orgrt/kimicode-runner.js';
import { spawnRunnerProcess } from '../../src/orgrt/process-group-spawn.js';
import { protectedTestDir } from '../helpers/protected-dir.js';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function collect(iter: AsyncIterable<AgentMessage>): Promise<AgentMessage[]> {
  const out: AgentMessage[] = [];
  for await (const m of iter) out.push(m);
  return out;
}

describe('runner grandchild pipe handling and codex empty-exit guard', () => {
  const cleanupPids: number[] = [];
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const pid of cleanupPids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    for (const dir of cleanupDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  });

  function makeFakeBin(script: string): { dir: string; bin: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monomind-grandchild-'));
    cleanupDirs.push(dir);
    const bin = path.join(dir, 'fake-cli.cjs');
    fs.writeFileSync(bin, `#!/usr/bin/env node\n${script}`);
    fs.chmodSync(bin, 0o755);
    return { dir, bin };
  }

  function codexArgs(dir: string, overrides: Partial<AgentRunArgs> = {}): AgentRunArgs {
    return {
      tools: [],
      prompt: (async function* () {
        yield 'hello';
      })(),
      systemPrompt: 'test role',
      cwd: dir,
      env: { CODEX_HOME: path.join(dir, 'codex-home') },
      maxTurns: 3,
      ...overrides,
    };
  }

  it('codex (scoped): ends the turn promptly when a grandchild holds stdout open', async () => {
    const pidFile = path.join(os.tmpdir(), `monomind-gc-scoped-${process.pid}-${Date.now()}.pid`);
    const { dir, bin } = makeFakeBin(`
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      fs.readFileSync(0, 'utf8');
      const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr_gc_1' }));
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'done' } }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2 } }));
      process.exit(0);
    `);
    try {
      const start = Date.now();
      const runner = new CodexAgentRunner(bin);
      const msgs = await Promise.race([
        collect(runner.run(codexArgs(dir))),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('hung waiting on grandchild pipe')), 4000)),
      ]);
      const elapsed = Date.now() - start;
      const gcPid = Number(fs.readFileSync(pidFile, 'utf8'));
      cleanupPids.push(gcPid);

      expect(elapsed).toBeLessThan(4000);
      expect(msgs.find((m) => m.type === 'assistant')?.text).toBe('done');
      expect(msgs.find((m) => m.type === 'result')?.subtype).toBe('success');
      expect(isAlive(gcPid)).toBe(true);
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        if (Number.isFinite(pid)) cleanupPids.push(pid);
        fs.rmSync(pidFile, { force: true });
      }
    }
  }, 10_000);

  it('codex (full access): ends the turn promptly and leaves a user background job alive', async () => {
    const pidFile = path.join(os.tmpdir(), `monomind-gc-full-${process.pid}-${Date.now()}.pid`);
    const { dir, bin } = makeFakeBin(`
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      fs.readFileSync(0, 'utf8');
      const bg = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(bg.pid));
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr_gc_2' }));
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'started server' } }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 8, output_tokens: 3 } }));
      process.exit(0);
    `);
    try {
      const start = Date.now();
      const runner = new CodexAgentRunner(bin);
      const msgs = await Promise.race([
        collect(runner.run(codexArgs(dir, { access: 'full' }))),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('hung waiting on grandchild pipe')), 4000)),
      ]);
      const elapsed = Date.now() - start;
      const bgPid = Number(fs.readFileSync(pidFile, 'utf8'));
      cleanupPids.push(bgPid);

      expect(elapsed).toBeLessThan(4000);
      expect(msgs.find((m) => m.type === 'assistant')?.text).toBe('started server');
      expect(msgs.find((m) => m.type === 'result')?.subtype).toBe('success');
      // Full-access background job started on purpose must survive the turn.
      expect(isAlive(bgPid)).toBe(true);
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        if (Number.isFinite(pid)) cleanupPids.push(pid);
        fs.rmSync(pidFile, { force: true });
      }
    }
  }, 10_000);

  it('acp: finishes cleanly without leaking pipes when an ACP agent leaves a grandchild holding stdout', async () => {
    const pidFile = path.join(os.tmpdir(), `monomind-gc-acp-${process.pid}-${Date.now()}.pid`);
    const { dir, bin } = makeFakeBin(`
      const fs = require('node:fs');
      const readline = require('node:readline');
      const { spawn } = require('node:child_process');
      const rl = readline.createInterface({ input: process.stdin });
      const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: 'sess-gc-1' } });
        } else if (msg.method === 'session/prompt') {
          const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
          fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
          send({ method: 'session/update', params: { sessionId: 'sess-gc-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp done' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 2 } } });
        }
      });
      rl.on('close', () => process.exit(0));
    `);
    try {
      const runner = new AcpAgentRunner();
      const args: AcpRunArgs = {
        tools: [],
        prompt: (async function* () {
          yield 'start bg';
        })(),
        systemPrompt: 'test role',
        cwd: dir,
        env: {},
        maxTurns: 3,
        acpCommand: [bin],
      };
      const msgs = await Promise.race([
        collect(runner.run(args)),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('hung waiting on ACP grandchild')), 4000)),
      ]);
      const gcPid = Number(fs.readFileSync(pidFile, 'utf8'));
      cleanupPids.push(gcPid);

      expect(msgs.find((m) => m.type === 'assistant')?.text).toBe('acp done');
      expect(msgs.find((m) => m.type === 'result')?.subtype).toBe('success');
      expect(isAlive(gcPid)).toBe(true);
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        if (Number.isFinite(pid)) cleanupPids.push(pid);
        fs.rmSync(pidFile, { force: true });
      }
    }
  }, 10_000);

  it('codex: treats exit 0 with no JSONL events as an error', async () => {
    const { dir, bin } = makeFakeBin(`
      require('node:fs').readFileSync(0, 'utf8');
      process.exit(0);
    `);
    const runner = new CodexAgentRunner(bin);
    await expect(collect(runner.run(codexArgs(dir)))).rejects.toThrow(/exit 0|no JSONL events/i);
  }, 10_000);

  it('kimi: treats exit 0 with no output events as an error (never result:success)', async () => {
    const { dir, bin } = makeFakeBin(`
      const argv = process.argv.slice(2);
      if (argv.includes('--help')) {
        console.log('Usage: kimi [OPTIONS]\\n  -p, --prompt [text]\\n  --stdin');
        process.exit(0);
      }
      require('node:fs').readFileSync(0, 'utf8');
      process.exit(0);
    `);
    const realDir = fs.realpathSync(dir);
    const mmHome = protectedTestDir('.kimi-empty-exit-');
    cleanupDirs.push(mmHome);
    const prevHome = process.env.MONOMIND_HOME;
    process.env.MONOMIND_HOME = mmHome;
    try {
      const runner = new KimiCodeAgentRunner(bin);
      await expect(
        collect(
          runner.run({
            tools: [],
            prompt: (async function* () {
              yield 'hello';
            })(),
            systemPrompt: 'test role',
            cwd: realDir,
            env: { KIMI_CODE_HOME: path.join(realDir, 'kimi-home') },
            maxTurns: 3,
            access: 'full',
          }),
        ),
      ).rejects.toThrow(/no output|exit 0|kimi/i);
    } finally {
      if (prevHome === undefined) delete process.env.MONOMIND_HOME;
      else process.env.MONOMIND_HOME = prevHome;
    }
  }, 10_000);

  it('spawnRunnerProcess: delivers all 20 MB written before exit even when the reader pauses 2 seconds', async () => {
    const TOTAL = 20 * 1024 * 1024;
    const { bin } = makeFakeBin(`
      const chunk = Buffer.alloc(65536, 0x61);
      let left = ${TOTAL};
      function pump() {
        while (left > 0) {
          const n = Math.min(left, chunk.length);
          left -= n;
          if (!process.stdout.write(chunk.subarray(0, n))) {
            process.stdout.once('drain', pump);
            return;
          }
        }
        process.stdout.end(() => process.exit(0));
      }
      pump();
    `);
    const proc = spawnRunnerProcess(
      bin,
      [],
      { stdio: ['ignore', 'pipe', 'pipe'] },
      { access: 'scoped' },
    );
    const closeP = new Promise<number | null>((res) => proc.child.on('close', (c) => res(c)));
    let bytes = 0;
    let paused = false;
    for await (const chunk of proc.child.stdout as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (!paused && bytes >= 128 * 1024) {
        paused = true;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    const code = await closeP;
    proc.stop();
    expect(code).toBe(0);
    expect(bytes).toBe(TOTAL);
  }, 15_000);

  it('spawnRunnerProcess: preserves buffered output when the child exits before a reader pauses 1s', async () => {
    const PAYLOAD = 'x'.repeat(40 * 1024);
    const { bin } = makeFakeBin(`
      process.stdout.write(${JSON.stringify(PAYLOAD)});
      process.exit(0);
    `);
    const proc = spawnRunnerProcess(
      bin,
      [],
      { stdio: ['ignore', 'pipe', 'pipe'] },
      { access: 'scoped' },
    );
    const exited = new Promise<void>((res) => proc.child.once('exit', () => res()));
    const closeP = new Promise<number | null>((res) => proc.child.on('close', (c) => res(c)));
    await exited;
    // Pause well past the post-exit idle window before reading anything.
    await new Promise((r) => setTimeout(r, 1000));
    let out = '';
    for await (const chunk of proc.child.stdout as AsyncIterable<Buffer>) {
      out += chunk.toString();
    }
    const code = await closeP;
    proc.stop();
    expect(code).toBe(0);
    expect(out.length).toBe(PAYLOAD.length);
  }, 10_000);

  it.each(['scoped', 'full'] as const)(
    'spawnRunnerProcess (%s): keeps pipes quietly drained so a background job writing after 1s finishes without SIGPIPE',
    async (access) => {
      const doneFile = path.join(os.tmpdir(), `monomind-bg-done-${access}-${process.pid}-${Date.now()}`);
      const pidFile = path.join(os.tmpdir(), `monomind-bg-pid-${access}-${process.pid}-${Date.now()}`);
      const bgScript = `setTimeout(() => { process.stdout.write('bg stdout log\\n'); process.stderr.write('bg stderr log\\n'); require('node:fs').writeFileSync(${JSON.stringify(doneFile)}, 'ok'); process.exit(0); }, 1000);`;
      const { bin } = makeFakeBin(`
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        const bg = spawn(process.execPath, ['-e', ${JSON.stringify(bgScript)}], { stdio: 'inherit' });
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(bg.pid));
        console.log('ready');
        process.exit(0);
      `);
      try {
        const start = Date.now();
        const proc = spawnRunnerProcess(
          bin,
          [],
          { stdio: ['pipe', 'pipe', 'pipe'] },
          { access },
        );
        let out = '';
        proc.child.stdout?.on('data', (c: Buffer) => {
          out += c.toString();
        });
        proc.child.stderr?.on('data', () => {});
        const code = await Promise.race([
          new Promise<number | null>((res) => proc.child.on('close', (c) => res(c))),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('close never fired')), 3000)),
        ]);
        const elapsed = Date.now() - start;
        const bgPid = Number(fs.readFileSync(pidFile, 'utf8'));
        cleanupPids.push(bgPid);

        expect(code).toBe(0);
        expect(out.trim()).toBe('ready');
        // Turn ended promptly before the 1s background job finished.
        expect(elapsed).toBeLessThan(900);
        proc.stop();

        // Wait for the 1s background job to write to stdout & stderr and finish cleanly.
        const deadline = Date.now() + 2500;
        while (!fs.existsSync(doneFile) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(fs.existsSync(doneFile)).toBe(true);
        expect(fs.readFileSync(doneFile, 'utf8')).toBe('ok');
      } finally {
        if (fs.existsSync(pidFile)) {
          const pid = Number(fs.readFileSync(pidFile, 'utf8'));
          if (Number.isFinite(pid)) cleanupPids.push(pid);
          fs.rmSync(pidFile, { force: true });
        }
        fs.rmSync(doneFile, { force: true });
      }
    },
    10_000,
  );
});
