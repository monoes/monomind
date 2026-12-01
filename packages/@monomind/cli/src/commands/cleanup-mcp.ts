/**
 * Cleanup — stopping this project's MCP server.
 *
 * A pid file is not proof of anything: `~/.monomind/mcp.pid` is shared by every
 * project, and a stale one names whatever process got the pid next. A process
 * is signaled only when its command line is a monomind MCP server's AND its
 * working directory is this project. What cannot be verified is left running.
 */

import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isMonomindMcpServerArgv, processArgv, processCwd } from '../mcp-pid-owner.js';
import { metaFilePath, serverPidFile } from '../mcp-server-process.js';

/** The process lookups and the signal; replaced in tests. */
export interface McpProcessOps {
  alive(pid: number): boolean;
  argv(pid: number): string[] | undefined;
  /** The process's working directory, undefined when it cannot be read. */
  cwd(pid: number): string | undefined;
  kill(pid: number, signal: NodeJS.Signals): void;
}

export const nodeProcessOps: McpProcessOps = {
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  argv: processArgv,
  cwd: processCwd,
  kill(pid, signal) {
    process.kill(pid, signal);
  },
};

const realDir = (dir: string): string => {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
};

/**
 * The pid files of the per-server records published next to `sharedPidFile`,
 * without those whose sidecar names another project. A record that names none
 * is included: the process itself is still checked before any signal.
 */
export function serverRecordFiles(sharedPidFile: string, projectDir: string): string[] {
  const dir = dirname(serverPidFile(sharedPidFile, 1));
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return []; // no server has published a record
  }
  return names
    .filter((name) => /^\d+\.pid$/.test(name))
    .map((name) => join(dir, name))
    .filter((file) => {
      try {
        const { cwd } = JSON.parse(readFileSync(metaFilePath(file), 'utf-8'));
        return typeof cwd !== 'string' || realDir(cwd) === realDir(projectDir);
      } catch {
        return true;
      }
    });
}

/** Why `pid` must not be stopped for `projectDir`; undefined when it is that project's MCP server. */
export function mcpServerRefusal(
  pid: number,
  projectDir: string,
  ops: McpProcessOps,
): string | undefined {
  const argv = ops.argv(pid);
  if (!argv) return 'its command line cannot be read';
  if (!isMonomindMcpServerArgv(argv)) return 'it is not a monomind MCP server';
  const cwd = ops.cwd(pid);
  if (!cwd) return 'its working directory cannot be read, so its project is unknown';
  if (realDir(cwd) !== realDir(projectDir)) {
    return `it is a monomind MCP server running in ${cwd}, not in this project`;
  }
  return undefined;
}

/**
 * Stop the server each pid file names, if it is this project's. A pid file is
 * removed once its process is gone or stopped, and kept while it names a live
 * process left running (another project's `mcp stop` still needs it).
 *
 * Signals processes: never call this for a preview.
 *
 * @returns what to tell the user
 */
export function stopMcpServers(
  projectDir: string,
  pidFiles: string[],
  ops: McpProcessOps = nodeProcessOps,
): string[] {
  const lines: string[] = [];
  for (const file of pidFiles) {
    try {
      if (!existsSync(file) || statSync(file).size > 32) continue;
      const text = readFileSync(file, 'utf-8').trim();
      const pid = /^\d+$/.test(text) ? Number(text) : 0;
      // 0 and 1 are the process group and init: never a server.
      if (pid > 1 && ops.alive(pid)) {
        const refusal = mcpServerRefusal(pid, projectDir, ops);
        if (refusal) {
          lines.push(`Left pid ${pid} running (named by ${file}): ${refusal}`);
          continue;
        }
        try {
          ops.kill(pid, 'SIGTERM');
        } catch (err) {
          lines.push(`Could not stop MCP server (pid ${pid}): ${(err as Error).message}`);
          continue;
        }
        lines.push(`Stopped MCP server (pid ${pid})`);
      }
      unlinkSync(file);
      // A server's own record has a sidecar with it.
      if (basename(dirname(file)) === 'mcp-servers') unlinkSync(metaFilePath(file));
    } catch {
      /* already gone */
    }
  }
  return lines;
}
