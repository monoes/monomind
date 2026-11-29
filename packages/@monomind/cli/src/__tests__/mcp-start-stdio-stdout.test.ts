/**
 * `mcp start` with any flag goes through the full CLI (bin/cli.js only takes
 * its raw fast path for a bare `mcp start`). On the stdio transport stdout is
 * the JSON-RPC stream, so the command's human output ("Initializing
 * server...", the status table, "MCP Server started") must go to stderr, and
 * the server must not send an unsolicited, non-standard `server.initialized`
 * message before the client's `initialize`. Runs the built CLI with a scratch
 * HOME and cwd.
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI_BIN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'cli.js');

// reason: the test drives the CLI over POSIX pipes and signals; Windows is covered by the fast-path test
describe.skipIf(process.platform === 'win32')(
  'mcp start -t stdio keeps stdout JSON-RPC only',
  () => {
    let root: string;

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'mcp-start-stdio-'));
    });
    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it('writes only JSON-RPC 2.0 messages to stdout and no server.initialized', async () => {
      const home = join(root, 'home');
      const cwd = join(root, 'proj');
      for (const d of [home, cwd]) mkdirSync(d, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: process.env.TMPDIR,
        XDG_DATA_HOME: join(home, '.local', 'share'),
        XDG_STATE_HOME: join(home, '.local', 'state'),
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_CACHE_HOME: join(home, '.cache'),
        XDG_RUNTIME_DIR: join(home, 'run'),
        NO_COLOR: '1',
        MONOMIND_NO_UPDATE_CHECK: '1',
      };

      const child = spawn(process.execPath, [CLI_BIN, 'mcp', 'start', '-t', 'stdio', '--verbose'], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stderr.on('data', (c) => {
        stderr += c;
      });

      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`no ping reply\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
            60_000,
          );
          child.stdout.on('data', (c) => {
            stdout += c;
            if (stdout.split('\n').some((l) => l.includes('"id":"ping-1"'))) {
              clearTimeout(timer);
              resolve();
            }
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
          });
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' })}\n`,
          );
        });
      } finally {
        child.kill('SIGKILL');
      }

      const lines = stdout.split('\n').filter((l) => l.trim());
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        let message: { jsonrpc?: string; method?: string };
        try {
          message = JSON.parse(line);
        } catch {
          throw new Error(`non-JSON line on stdout: ${line}`);
        }
        expect(message.jsonrpc).toBe('2.0');
        expect(message.method).not.toBe('server.initialized');
      }
    }, 90_000);
  },
);
