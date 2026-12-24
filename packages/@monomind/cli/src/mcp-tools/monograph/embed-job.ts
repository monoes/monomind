/**
 * Runs one embedding job (embed-child.ts) in a process of its own and waits for
 * it. The child ends when this process does.
 */

import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./embed-child.js', import.meta.url));
const STDERR_TAIL = 2_000;

export function runEmbedJob(dbPath: string): Promise<void> {
  return new Promise((done, fail) => {
    // stdout is the MCP protocol's, so the child gets none of it.
    const child = fork(CHILD, [dbPath], {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_TAIL);
    });
    child.on('error', fail);
    child.on('close', (code, signal) => {
      if (code === 0) done();
      else fail(new Error(stderr.trim() || `embedding process ended (${signal ?? code})`));
    });
  });
}
