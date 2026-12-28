// packages/@monomind/cli/__tests__/orgrt/tool-provider-close.test.ts
// Verifies ProviderProcess.close() while start() is in flight does not leak a live child process.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { normalizeProvider, ProviderProcess } from '../../src/orgrt/tool-providers-process.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('ProviderProcess close during start', () => {
  it('kills the child process and leaves no live child when close() is called mid-start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orgrt-provider-close-'));
    const pidFile = join(dir, 'child.pid');
    const serverScript = join(dir, 'slow-mcp.mjs');
    // Minimal MCP stdio server: writes its PID immediately, delays initialize reply by 400ms,
    // and stays alive on stdin until killed.
    writeFileSync(
      serverScript,
      `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'slow', version: '1.0' } },
        }) + '\\n');
      }, 400);
    }
  } catch {}
});
setInterval(() => {}, 10_000);
`,
    );

    const cfg = normalizeProvider({
      name: 'slow-provider',
      command: process.execPath,
      args: [serverScript],
      timeout_ms: 5_000,
      idle_ms: 60_000,
    });
    const proc = new ProviderProcess(
      cfg,
      { org: 'test-org', run: 'run-1', role: 'worker', root: dir },
      dir,
    );

    const callPromise = proc.call('ping', {}, { org: 'test-org', run: 'run-1', role: 'worker', turn: 1 });
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000, interval: 10 });
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(childPid).toBeGreaterThan(0);

    // Close while client.start() is still waiting on the delayed initialize response
    proc.close();
    const res = await callPromise;
    expect(res).toMatch(/^ERROR:/);

    // Wait briefly past the 400ms initialize delay to ensure no zombie child survives
    await new Promise((r) => setTimeout(r, 550));
    expect(proc.pid).toBeUndefined();
    expect(isPidAlive(childPid)).toBe(false);
  }, 10_000);
});
