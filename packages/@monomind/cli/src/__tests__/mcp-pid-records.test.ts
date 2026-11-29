/**
 * `mcp stop` could kill another session's MCP server: every server wrote the
 * same `~/.monomind/mcp.pid`, so the last one to start owned the file and a
 * `mcp stop` in any project signalled it. Each server now publishes its own
 * record (`mcp-servers/<pid>.pid` + `.json`, with its project directory), and
 * stop/status only pick the records of the current project. The old single
 * file is still read, so a server started before the upgrade is not orphaned.
 *
 * No real process is signalled: process.kill is stubbed, the argv check is
 * mocked, and the pids are fake.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const owner = vi.hoisted(() => ({
  isMonomind: (_pid: number): boolean => true,
  cwdOf: (_pid: number): string | undefined => undefined,
}));

vi.mock('../mcp-pid-owner.js', () => ({
  isMonomindMcpServer: (pid: number) => owner.isMonomind(pid),
  isMonomindMcpServerArgv: () => true,
  processArgv: () => undefined,
  processCwd: (pid: number) => owner.cwdOf(pid),
}));

import { MCPServerManager } from '../mcp-server.js';
import { writePidFile } from '../mcp-server-process.js';
import { DEFAULT_OPTIONS, type MCPServerOptions } from '../mcp-server-types.js';

const A = 911_111;
const B = 922_222;
const LEGACY = 933_333;

let dir: string;
let pidFile: string;
let alive: Set<number>;
let signals: Array<[number, string | number | undefined]>;
const originalCwd = process.env.MONOMIND_CWD;

function opts(extra: MCPServerOptions = {}) {
  return { ...DEFAULT_OPTIONS, pidFile, ...extra };
}

async function publish(project: string, pid: number, extra: MCPServerOptions): Promise<void> {
  process.env.MONOMIND_CWD = project;
  await writePidFile(opts(extra), new Date(), pid);
}

function manager(project: string): MCPServerManager {
  process.env.MONOMIND_CWD = project;
  const m = new MCPServerManager({ pidFile });
  (m as unknown as { isProcessRunning: (pid: number) => boolean }).isProcessRunning = (pid) =>
    alive.has(pid);
  return m;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'monomind-mcp-records-'));
  pidFile = join(dir, 'mcp.pid');
  alive = new Set([A, B, LEGACY]);
  signals = [];
  owner.isMonomind = () => true;
  owner.cwdOf = () => undefined;
  vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => {
    if (sig === 0) {
      if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      return true;
    }
    signals.push([pid, sig]);
    alive.delete(pid);
    return true;
  }) as typeof process.kill);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalCwd === undefined) delete process.env.MONOMIND_CWD;
  else process.env.MONOMIND_CWD = originalCwd;
  rmSync(dir, { force: true, recursive: true });
});

describe('per-server MCP pid records', () => {
  it('two servers in different projects keep separate records', async () => {
    await publish('/proj/a', A, { transport: 'http', port: 4001 });
    await publish('/proj/b', B, { transport: 'http', port: 4002 });

    expect(existsSync(join(dir, 'mcp-servers', `${A}.pid`))).toBe(true);
    expect(existsSync(join(dir, 'mcp-servers', `${B}.pid`))).toBe(true);
  });

  it('status reports this project server, and lists the others', async () => {
    await publish('/proj/a', A, { transport: 'http', port: 4001 });
    await publish('/proj/b', B, { transport: 'http', port: 4002 });

    const m = manager('/proj/a');
    (m as unknown as { checkHealth: () => Promise<unknown> }).checkHealth = async () => ({
      healthy: true,
    });
    const status = await m.getStatus();

    expect(status.running).toBe(true);
    expect(status.pid).toBe(A);
    expect(status.port).toBe(4001);
    expect(status.servers?.map((s) => s.pid).sort()).toEqual([A, B].sort());
  });

  it('stop in project A signals only A, never the newer server of project B', async () => {
    await publish('/proj/a', A, { transport: 'http', port: 4001 });
    await publish('/proj/b', B, { transport: 'http', port: 4002 });

    await manager('/proj/a').stop();

    expect(signals.map(([pid]) => pid)).toEqual([A]);
    expect(existsSync(join(dir, 'mcp-servers', `${A}.pid`))).toBe(false);
    expect(existsSync(join(dir, 'mcp-servers', `${B}.pid`))).toBe(true);
  });

  it('a project with no server of its own stops nothing', async () => {
    await publish('/proj/b', B, { transport: 'http', port: 4002 });

    const m = manager('/proj/a');
    expect((await m.getStatus()).running).toBe(false);
    await m.stop();
    expect(signals).toEqual([]);
  });

  it('stop(pid) stops the named server and nothing else', async () => {
    await publish('/proj/a', A, { transport: 'stdio' });
    await publish('/proj/a', B, { transport: 'stdio' });

    await manager('/proj/a').stop(false, B);

    expect(signals.map(([pid]) => pid)).toEqual([B]);
  });

  it('never signals a record whose pid is no longer a monomind MCP server', async () => {
    await publish('/proj/a', A, { transport: 'http', port: 4001 });
    owner.isMonomind = () => false;

    await manager('/proj/a').stop();

    expect(signals).toEqual([]);
  });

  it('drops records of servers that are gone', async () => {
    await publish('/proj/a', A, { transport: 'http', port: 4001 });
    alive.delete(A);

    expect((await manager('/proj/a').getStatus()).running).toBe(false);
    expect(existsSync(join(dir, 'mcp-servers', `${A}.pid`))).toBe(false);
  });

  it('still reads the old single pid file, matched to the project by its cwd', async () => {
    writeFileSync(pidFile, String(LEGACY));
    owner.cwdOf = (pid) => (pid === LEGACY ? '/proj/a' : undefined);

    const status = await manager('/proj/a').getStatus();
    expect(status.running).toBe(true);
    expect(status.pid).toBe(LEGACY);

    expect((await manager('/proj/b').getStatus()).running).toBe(false);

    await manager('/proj/a').stop();
    expect(signals.map(([pid]) => pid)).toEqual([LEGACY]);
    expect(existsSync(pidFile)).toBe(false);
  });

  it('lists an old-file server whose project is unknown, so --pid can still stop it', async () => {
    writeFileSync(pidFile, String(LEGACY));

    const m = manager('/proj/a');
    expect((await m.getStatus()).servers?.map((s) => s.pid)).toEqual([LEGACY]);
    await m.stop(false, LEGACY);
    expect(signals.map(([pid]) => pid)).toEqual([LEGACY]);
  });
});
