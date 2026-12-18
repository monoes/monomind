/**
 * PID file, runtime-meta sidecar, process probing and health-request helpers
 * for MCPServerManager. Split out of mcp-server.ts; each takes the state it
 * needs explicitly instead of reading `this`.
 */

import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { isMonomindMcpServer, processCwd } from './mcp-pid-owner.js';
import type { MCPServerOptions, McpRuntimeMeta } from './mcp-server-types.js';
import { windowsProcess } from './shared/proc-info.js';
import { monomindDir } from './utils/setup-dir.mjs';

type PidOptions = Required<MCPServerOptions>;

/**
 * Path of the sidecar that records *how* the running server was started.
 * The PID file itself must stay a bare PID — external tooling reads it.
 */
export function metaFilePath(pidFile: string): string {
  return `${pidFile.replace(/\.pid$/, '')}.json`;
}

/**
 * Every server publishes its own record, `mcp-servers/<pid>.pid` (a bare PID)
 * plus the `.json` sidecar, next to `options.pidFile`. One shared file let
 * concurrent servers overwrite each other, so `mcp stop` in one project could
 * kill another session's server. `options.pidFile` itself is now only read,
 * for servers an older version started.
 */
export function serverPidFile(pidFile: string, pid: number): string {
  return path.join(path.dirname(pidFile), 'mcp-servers', `${pid}.pid`);
}

/** The project a server belongs to: the directory it was started for. */
export function projectDir(): string {
  return path.resolve(process.env.MONOMIND_CWD || process.cwd());
}

export interface McpServerRecord {
  pid: number;
  /** The pid file the record came from. */
  pidFile: string;
  meta: McpRuntimeMeta | null;
  /** From the old shared `mcp.pid`. */
  legacy: boolean;
}

export async function writePidFile(
  options: PidOptions,
  startTime: Date | undefined,
  childPid: number | undefined,
): Promise<void> {
  const pid = childPid || process.pid;
  const file = serverPidFile(options.pidFile, pid);
  // Ensure the state dir exists (user-private, not /tmp)
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // wx flag = O_CREAT | O_EXCL: fails fast on a pre-existing path including
  // a symlinked one, so we never follow an attacker-staged link to write
  // PIDs into ~/.ssh/authorized_keys or similar.
  try {
    await fs.promises.writeFile(file, String(pid), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      // A record left by a dead process that had this PID. Replace it by
      // unlinking-then-creating with O_EXCL again — never write through an
      // existing path that might be a symlink.
      await fs.promises.unlink(file);
      await fs.promises.writeFile(file, String(pid), { flag: 'wx', mode: 0o600 });
    } else {
      throw e;
    }
  }

  await writeRuntimeMeta(options, startTime, pid);
}

/** Record the runtime parameters `mcp status`/`mcp health` report back. */
export async function writeRuntimeMeta(
  options: PidOptions,
  startTime: Date | undefined,
  pid: number,
): Promise<void> {
  const meta: McpRuntimeMeta = {
    pid,
    transport: options.transport,
    host: options.host,
    port: options.port,
    startedAt: (startTime ?? new Date()).toISOString(),
    cwd: projectDir(),
  };
  try {
    await fs.promises.writeFile(
      metaFilePath(serverPidFile(options.pidFile, pid)),
      JSON.stringify(meta),
      { mode: 0o600 },
    );
  } catch {
    // Best-effort: a missing sidecar only costs status its extra detail,
    // it must never fail an otherwise healthy start.
  }
}

async function readMetaAt(pidFile: string): Promise<McpRuntimeMeta | null> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(metaFilePath(pidFile), 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as McpRuntimeMeta) : null;
  } catch {
    return null;
  }
}

async function readPidAt(pidFile: string): Promise<number | null> {
  try {
    const pid = parseInt((await fs.promises.readFile(pidFile, 'utf8')).trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Every published record, liveness unchecked; the old shared file last. */
export async function readServerRecords(options: PidOptions): Promise<McpServerRecord[]> {
  const records: McpServerRecord[] = [];
  const dir = path.dirname(serverPidFile(options.pidFile, 1));
  let names: string[] = [];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    /* no server has published a record yet */
  }
  for (const name of names.sort()) {
    const m = /^(\d+)\.pid$/.exec(name);
    if (!m) continue;
    const file = path.join(dir, name);
    const pid = await readPidAt(file);
    // A record names itself: a file whose content disagrees was not ours.
    if (pid === null || pid !== Number(m[1])) continue;
    records.push({ pid, pidFile: file, meta: await readMetaAt(file), legacy: false });
  }
  const legacyPid = await readPidAt(options.pidFile);
  if (legacyPid !== null && !records.some((r) => r.pid === legacyPid)) {
    records.push({
      pid: legacyPid,
      pidFile: options.pidFile,
      meta: await readMetaAt(options.pidFile),
      legacy: true,
    });
  }
  return records;
}

/** The project directory a server runs for; for an old-file record, its cwd. */
export function recordCwd(r: McpServerRecord): string | undefined {
  return r.meta?.cwd ?? (r.legacy ? processCwd(r.pid) : undefined);
}

/** True only when the record positively names this project. */
export function isProjectRecord(r: McpServerRecord): boolean {
  const cwd = recordCwd(r);
  return cwd !== undefined && path.resolve(cwd) === projectDir();
}

export function summarizeRecord(r: McpServerRecord) {
  return { pid: r.pid, transport: r.meta?.transport, port: r.meta?.port, cwd: recordCwd(r) };
}

/** Remove one server's pid file and sidecar. */
export async function removeServerRecord(record: Pick<McpServerRecord, 'pidFile' | 'legacy'>) {
  try {
    await fs.promises.unlink(record.pidFile);
  } catch {
    // Ignore errors
  }
  try {
    await fs.promises.unlink(metaFilePath(record.pidFile));
  } catch {
    // Ignore — the sidecar is optional (older servers left none).
  }
  if (!record.legacy) return;
  // Also clean up legacy PID file location from older versions
  try {
    await fs.promises.unlink(path.join(monomindDir(projectDir()), 'mcp-server.pid'));
  } catch {
    // Ignore — file may not exist
  }
}

/**
 * Check if process is running AND is a node/monomind process.
 * Plain `kill -0` returns true for any process with the same owner,
 * which causes false positives when the OS recycles the PID.
 */
export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  // Verify it's actually our MCP server process (guards against PID reuse by
  // an unrelated Node.js program that happened to get the same PID).
  // We require the command line to mention both "node"/"npx" AND "monomind"/"mcp".
  try {
    const cmdline =
      process.platform === 'win32'
        ? windowsProcess(pid)?.commandLine
        : execSync(`cat /proc/${pid}/cmdline 2>/dev/null || ps -p ${pid} -o args= 2>/dev/null`, {
            encoding: 'utf8',
            timeout: 1000,
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
    // Windows could not disclose it: same fallback as any unreadable process.
    if (cmdline === undefined) return true;
    const isMonomindMcp =
      (cmdline.includes('node') || cmdline.includes('npx')) &&
      (cmdline.includes('monomind') || cmdline.includes('mcp'));
    return isMonomindMcp;
  } catch {
    // If we can't inspect the process (macOS, Windows, permissions), fall back to kill check
    return true;
  }
}

/**
 * Terminate a detached server process by PID (see stop()). SIGTERM first so
 * the daemon can close connections, escalating to SIGKILL if it outstays the
 * grace period.
 */
export async function signalDetachedServer(pid: number, force: boolean): Promise<void> {
  const GRACE_MS = 5000;
  const POLL_MS = 100;

  // #502 review: never signal a pid from mcp.pid that isn't our server.
  if (!isMonomindMcpServer(pid)) return;
  try {
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // Already gone — nothing to wait for.
    return;
  }

  const deadline = Date.now() + GRACE_MS;
  while (Date.now() < deadline && isProcessRunning(pid)) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }

  if (isProcessRunning(pid) && isMonomindMcpServer(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Raced with the process exiting on its own.
    }
  }
}

/**
 * Make HTTP request
 */
export async function httpRequest(url: string, method: string, timeout: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);

    const req = http.request(
      {
        hostname: urlObj.hostname,
        port: urlObj.port,
        path: urlObj.pathname,
        method,
        timeout,
      },
      (res: any) => {
        let data = '';
        res.on('data', (chunk: string) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve({ status: res.statusCode === 200 ? 'ok' : 'error' });
          }
        });
      },
    );

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });

    req.end();
  });
}
