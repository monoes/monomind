// Native Windows must never run POSIX `ps` (Git for Windows' MSYS `ps` rejects
// -o and writes "ps: unknown option" to the inherited stderr). The win32
// branches ask PowerShell/CIM instead, and fall back to "unknown" when that
// fails.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileSync = vi.fn();
const spawnSync = vi.fn();
const execSync = vi.fn();
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  execFileSync: (...a: unknown[]) => execFileSync(...a),
  spawnSync: (...a: unknown[]) => spawnSync(...a),
  execSync: (...a: unknown[]) => execSync(...a),
}));

import { isMonomindMcpServer, processArgv } from '../mcp-pid-owner.js';
import { parentOf } from '../mesh/session-files.js';
import { listGroupMembers } from '../orgrt/process-tree.js';
import { pidsWithMarker } from '../orgrt/process-tree-marker.js';
import { processStartId } from '../orgrt/run-liveness.js';
import { windowsProcess } from '../shared/proc-info.js';

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const DEAD = 2147483000; // no /proc entry on any platform

const psCalls = () =>
  [...execFileSync.mock.calls, ...spawnSync.mock.calls, ...execSync.mock.calls].filter(
    (c) => c[0] === 'ps' || String(c[0]).startsWith('ps '),
  );

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  execFileSync.mockReset();
  spawnSync.mockReset();
  execSync.mockReset();
});
afterEach(() => {
  if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
});

const cim = (ppid: number, start: string, cmd: string) => `${ppid}\r\n${start}\r\n${cmd}\r\n`;

describe('windowsProcess', () => {
  it('parses parent pid, start time and command line from one PowerShell call', () => {
    execFileSync.mockReturnValue(
      cim(77, '2026-12-18T10:00:00.1234567Z', 'node C:\\x\\monomind.js mcp start'),
    );
    expect(windowsProcess(DEAD)).toEqual({
      ppid: 77,
      startedAt: '2026-12-18T10:00:00.1234567Z',
      commandLine: 'node C:\\x\\monomind.js mcp start',
    });
    const [exe, , opts] = execFileSync.mock.calls[0];
    expect(exe).toBe('powershell.exe');
    expect(opts.stdio).toEqual(['ignore', 'pipe', 'ignore']);
  });

  it('is undefined for a missing process, a failing PowerShell, or a bad pid', () => {
    execFileSync.mockReturnValue('');
    expect(windowsProcess(DEAD)).toBeUndefined();
    execFileSync.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(windowsProcess(DEAD)).toBeUndefined();
    expect(windowsProcess(0)).toBeUndefined();
    expect(windowsProcess(Number.NaN)).toBeUndefined();
  });
});

describe('win32 call sites never spawn ps', () => {
  it('processStartId uses the CIM creation time as pid-reuse identity', () => {
    execFileSync.mockReturnValue(cim(1, '2026-12-18T10:00:00.0000000Z', 'x'));
    expect(processStartId(DEAD)).toBe('win32:2026-12-18T10:00:00.0000000Z');
    execFileSync.mockReturnValue('');
    expect(processStartId(DEAD)).toBeUndefined();
    expect(psCalls()).toEqual([]);
  });

  it('processArgv and isMonomindMcpServer read the CIM command line', () => {
    execFileSync.mockReturnValue(cim(1, 's', 'node C:\\x\\monomind\\cli.js mcp start'));
    expect(processArgv(DEAD)).toEqual(['node', 'C:\\x\\monomind\\cli.js', 'mcp', 'start']);
    expect(isMonomindMcpServer(DEAD)).toBe(true);
    execFileSync.mockImplementation(() => {
      throw new Error('no powershell');
    });
    expect(processArgv(DEAD)).toBeUndefined();
    expect(psCalls()).toEqual([]);
  });

  it('parentOf reads the CIM parent pid', () => {
    execFileSync.mockReturnValue(cim(4242, 's', 'c'));
    expect(parentOf(DEAD)).toBe(4242);
    execFileSync.mockReturnValue('');
    expect(parentOf(DEAD)).toBeUndefined();
    expect(psCalls()).toEqual([]);
  });

  it('process-tree discovery and marker scan are unsupported without spawning anything', () => {
    expect(listGroupMembers(DEAD)).toEqual({ pids: [], supported: false });
    expect(pidsWithMarker('tok')).toEqual([]);
    expect(psCalls()).toEqual([]);
    expect(execFileSync).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
