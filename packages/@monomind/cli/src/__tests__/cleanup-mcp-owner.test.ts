// `cleanup --force` signaled whatever pid ~/.monomind/mcp.pid named as long as
// its command line mentioned node and monomind (or the project path): another
// project's server, or any such process holding a recycled pid.
//
// No test here signals a real process: `process.kill` is replaced throughout.

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { cleanupCommand } from '../commands/cleanup.js';
import {
  type McpProcessOps,
  mcpServerRefusal,
  nodeProcessOps,
  stopMcpServers,
} from '../commands/cleanup-mcp.js';
import type { CommandContext } from '../types.js';
import { mkdtempSync } from './tmp-track.js';

vi.mock('../utils/resource-governor.js', () => ({ reapOrphanedSdkProcesses: () => 0 }));

const SERVER = ['node', '/usr/lib/node_modules/monomind/bin/cli.js', 'mcp', 'start'];
const PID = 424242;

let project: string;
let other: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-mcp-project-')));
  other = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-mcp-other-')));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fakeOps(over: Partial<McpProcessOps> = {}) {
  return {
    alive: vi.fn<McpProcessOps['alive']>(over.alive ?? (() => true)),
    argv: vi.fn<McpProcessOps['argv']>(over.argv ?? (() => SERVER)),
    cwd: vi.fn<McpProcessOps['cwd']>(over.cwd ?? (() => project)),
    kill: vi.fn<McpProcessOps['kill']>(over.kill ?? (() => {})),
  };
}

describe('mcpServerRefusal', () => {
  it('accepts a monomind MCP server running in this project', () => {
    expect(mcpServerRefusal(PID, project, fakeOps())).toBeUndefined();
  });

  it.each([
    [{ argv: () => undefined }, /command line cannot be read/],
    [{ argv: () => ['node', '/srv/monomind-notes/server.js'] }, /not a monomind MCP server/],
    [{ cwd: () => undefined }, /working directory cannot be read/],
  ])('refuses what it cannot verify (%#)', (over, reason) => {
    expect(mcpServerRefusal(PID, project, fakeOps(over))).toMatch(reason);
  });

  it("refuses another project's server and names its directory", () => {
    expect(mcpServerRefusal(PID, project, fakeOps({ cwd: () => other }))).toContain(other);
  });
});

describe('stopMcpServers', () => {
  function pidFile(content = String(PID)): string {
    const file = join(project, 'mcp.pid');
    writeFileSync(file, content);
    return file;
  }

  it('stops this project server and removes its pid file', () => {
    const file = pidFile();
    const ops = fakeOps();

    const lines = stopMcpServers(project, [file], ops);

    expect(ops.kill.mock.calls).toEqual([[PID, 'SIGTERM']]);
    expect(existsSync(file)).toBe(false);
    expect(lines.join()).toContain(`Stopped MCP server (pid ${PID})`);
  });

  it('keeps the pid file of a live process it leaves running, and says why', () => {
    const file = pidFile();
    const ops = fakeOps({ cwd: () => other });

    const lines = stopMcpServers(project, [file], ops);

    expect(ops.kill).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(String(PID));
    expect(lines.join()).toContain(`Left pid ${PID} running`);
    expect(lines.join()).toContain(file);
  });

  it('removes a stale pid file without signaling anything', () => {
    const file = pidFile();
    const ops = fakeOps({ alive: () => false });

    expect(stopMcpServers(project, [file], ops)).toEqual([]);
    expect(ops.kill).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
  });

  it.each(['', 'abc', '-1', '0', '1', '12abc'])('never signals for the pid file "%s"', (text) => {
    const ops = fakeOps();

    stopMcpServers(project, [pidFile(text)], ops);

    expect(ops.alive).not.toHaveBeenCalled();
    expect(ops.kill).not.toHaveBeenCalled();
  });

  it('reports a signal that fails and keeps the pid file', () => {
    const file = pidFile();
    const ops = fakeOps({
      kill: () => {
        throw new Error('EPERM');
      },
    });

    expect(stopMcpServers(project, [file], ops).join()).toContain('EPERM');
    expect(existsSync(file)).toBe(true);
  });
});

describe('cleanup and the legacy ~/.monomind/mcp.pid', () => {
  let legacy: string;
  let printed: string[];
  let kill: MockInstance<typeof process.kill>;

  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), 'cleanup-mcp-home-'));
    vi.stubEnv('HOME', home);
    mkdirSync(join(home, '.monomind'), { recursive: true });
    legacy = join(home, '.monomind', 'mcp.pid');
    printed = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      printed.push(String(chunk));
      return true;
    });
    kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  });

  const cleanup = (flags: Record<string, unknown>) =>
    cleanupCommand.action?.({ cwd: project, flags, args: [] } as unknown as CommandContext);
  const signals = () => kill.mock.calls.filter(([, signal]) => signal !== 0);

  it('leaves an unrelated node process whose command mentions monomind', async () => {
    // This test runner: a node process under a monomind path.
    writeFileSync(legacy, String(process.ppid));

    await cleanup({ force: true });

    expect(signals()).toEqual([]);
    expect(existsSync(legacy)).toBe(true);
    expect(printed.join('')).toContain(`Left pid ${process.ppid} running`);
  });

  it("leaves another project's MCP server", async () => {
    writeFileSync(legacy, String(PID));
    vi.spyOn(nodeProcessOps, 'argv').mockReturnValue(SERVER);
    vi.spyOn(nodeProcessOps, 'cwd').mockReturnValue(other);

    await cleanup({ force: true });

    expect(signals()).toEqual([]);
    expect(printed.join('')).toContain(other);
  });

  it("stops this project's MCP server", async () => {
    writeFileSync(legacy, String(PID));
    vi.spyOn(nodeProcessOps, 'argv').mockReturnValue(SERVER);
    vi.spyOn(nodeProcessOps, 'cwd').mockReturnValue(project);

    await cleanup({ force: true });

    expect(signals()).toEqual([[PID, 'SIGTERM']]);
  });

  /** What a current server publishes: `mcp-servers/<pid>.pid` and `<pid>.json`. */
  function serverRecord(cwd: string) {
    const dir = join(dirname(legacy), 'mcp-servers');
    mkdirSync(dir, { recursive: true });
    const record = { pid: join(dir, `${PID}.pid`), meta: join(dir, `${PID}.json`) };
    writeFileSync(record.pid, String(PID));
    writeFileSync(record.meta, JSON.stringify({ pid: PID, cwd }));
    return record;
  }

  it("stops this project's server from its own record and removes the record", async () => {
    const record = serverRecord(project);
    vi.spyOn(nodeProcessOps, 'argv').mockReturnValue(SERVER);
    vi.spyOn(nodeProcessOps, 'cwd').mockReturnValue(project);

    await cleanup({ force: true });

    expect(signals()).toEqual([[PID, 'SIGTERM']]);
    expect(existsSync(record.pid)).toBe(false);
    expect(existsSync(record.meta)).toBe(false);
  });

  it("neither signals nor reports another project's recorded server", async () => {
    const record = serverRecord(other);
    vi.spyOn(nodeProcessOps, 'argv').mockReturnValue(SERVER);
    vi.spyOn(nodeProcessOps, 'cwd').mockReturnValue(other);

    await cleanup({ force: true });

    expect(signals()).toEqual([]);
    expect(existsSync(record.pid)).toBe(true);
    expect(existsSync(record.meta)).toBe(true);
    expect(printed.join('')).not.toContain(String(PID));
  });

  it.each([{}, { dryRun: true }, { force: true, dryRun: true }])(
    'a preview (%o) signals nothing, not even to probe',
    async (flags) => {
      writeFileSync(legacy, String(PID));
      vi.spyOn(nodeProcessOps, 'argv').mockReturnValue(SERVER);
      vi.spyOn(nodeProcessOps, 'cwd').mockReturnValue(project);

      await cleanup(flags);

      expect(kill).not.toHaveBeenCalled();
      expect(existsSync(legacy)).toBe(true);
    },
  );
});
