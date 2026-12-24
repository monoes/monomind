// packages/@monomind/cli/src/shared/proc-info.ts
// Process facts on native Windows, where POSIX `ps` does not exist — or, with
// Git for Windows on PATH, is Git's MSYS `ps`, which rejects `-o`/`-axo`,
// prints "ps: unknown option -- o" to the inherited stderr and exits 1.
// Callers take this branch on win32 instead of spawning `ps`.
import { execFileSync } from 'node:child_process';

export interface WinProcess {
  ppid?: number;
  /** Full command line; undefined when Windows will not disclose it. */
  commandLine?: string;
  /** Creation time as ISO-8601 UTC; stable for the process's whole life. */
  startedAt?: string;
}

// CIM, not wmic (removed from current Windows 11). Fields are one per line so
// a command line (single-line on Windows) needs no escaping.
const SCRIPT = (pid: number) =>
  `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { ` +
  `$p.ParentProcessId; ` +
  `if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { '' }; ` +
  `$p.CommandLine }`;

/** Parent pid, start time and command line of `pid` via PowerShell/CIM, or
 *  undefined when the process is gone or PowerShell is unavailable. Never
 *  writes to the caller's stderr. */
export function windowsProcess(pid: number): WinProcess | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', SCRIPT(pid)],
      {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const [ppid, startedAt, ...rest] = out.split(/\r?\n/);
    if (ppid === undefined || !/^\d+$/.test(ppid.trim())) return undefined;
    const commandLine = rest.join(' ').trim();
    return {
      ppid: Number(ppid) || undefined,
      startedAt: startedAt?.trim() || undefined,
      commandLine: commandLine || undefined,
    };
  } catch {
    return undefined;
  }
}
