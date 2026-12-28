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
import { spawnRunnerProcess } from '../../src/orgrt/process-group-spawn.js';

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

  it('spawnRunnerProcess: destroys inherited pipes shortly after child exit so close fires without killing grandchild', async () => {
    const pidFile = path.join(os.tmpdir(), `monomind-gc-spawn-${process.pid}-${Date.now()}.pid`);
    const { bin } = makeFakeBin(`
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
      console.log('ready');
      process.exit(0);
    `);
    try {
      const proc = spawnRunnerProcess(
        bin,
        [],
        { stdio: ['pipe', 'pipe', 'pipe'] },
        { access: 'scoped' },
      );
      let out = '';
      proc.child.stdout?.on('data', (c: Buffer) => {
        out += c.toString();
      });
      const code = await Promise.race([
        new Promise<number | null>((res) => proc.child.on('close', (c) => res(c))),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('close never fired')), 3000)),
      ]);
      const gcPid = Number(fs.readFileSync(pidFile, 'utf8'));
      cleanupPids.push(gcPid);

      expect(code).toBe(0);
      expect(out.trim()).toBe('ready');
      expect(proc.child.stdout?.destroyed).toBe(true);
      expect(isAlive(gcPid)).toBe(true);
      proc.stop();
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        if (Number.isFinite(pid)) cleanupPids.push(pid);
        fs.rmSync(pidFile, { force: true });
      }
    }
  }, 10_000);
});
