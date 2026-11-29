/**
 * Regression tests for two release-blocking QA findings, both traced to the
 * same root cause in bin/cli.js's `isExplicitMCP` fast path:
 *
 *  1. `monomind mcp start --help` / `-h` did not print help — it silently
 *     started a real MCP server instead (reproducible 2x).
 *  2. `monomind mcp start -t http -p <port>` ignored the transport/port
 *     flags entirely — always started stdio mode, contradicting `mcp
 *     --help`'s own documented HTTP example.
 *  3. `mcp status` / `mcp health` reported the server as NOT running while a
 *     genuinely-alive stdio server was confirmed via `ps` at the same
 *     instant (a separate false-negative bug, same root cause's blast
 *     radius — see below).
 *
 * Root cause: `isExplicitMCP` matched ANY `mcp start ...` invocation with
 * non-TTY stdin, regardless of what else was on the command line. Once
 * matched, the whole CLI parser/dispatcher (index.ts, where --help handling
 * and mcp.ts's real `startCommand` — the only place --transport/--port/
 * --daemon/--force/--tools are actually read — both live) was bypassed
 * entirely in favor of a raw, hardcoded, stdio-only JSON-RPC loop with none
 * of that logic. That fast path also never went through
 * MCPServerManager.start(), so it never wrote a PID file, which is what
 * `mcp status`/`mcp health` (run as a separate process) read to detect a
 * live server — hence finding 3's false negative on an entirely legitimate,
 * un-flagged `mcp start` invocation.
 *
 * Fix:
 *  - The fast path now only matches the truly bare invocation (`mcp` or
 *    `mcp start`, no further arguments) — which is also exactly what real
 *    MCP clients (Claude Desktop, etc.) actually spawn. Any additional
 *    argument (--help, -t, -p, ...) defers to the full CLI, so all of
 *    mcp.ts's flag handling (including --help) applies uniformly.
 *  - The fast path now writes/cleans up a PID file at the same path and in
 *    the same format as MCPServerManager.writePidFile(), so `mcp status`/
 *    `mcp health` can see it from a separate process.
 *
 * This file asserts both properties at the source level (like
 * bin-cli-exit-path.test.ts, for the same reason: the fast path only
 * activates with non-TTY stdin and dynamically imports compiled dist/
 * modules, so exercising it as a real subprocess would require a prior
 * build and isn't suitable for the unit suite). Full behavioral
 * verification — spawning a built binary and checking `mcp start --help`,
 * `mcp start -t http -p <port>`, and `mcp status` against a live bare
 * `mcp start` — was done manually against release 2.11.1 and is recorded in
 * the fix's commit message.
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN = join(__dirname, '..', '..', 'bin', 'cli.js');
const MCP_SERVER_BIN = join(__dirname, '..', '..', 'bin', 'mcp-server.js');

function readBin(): string {
  return readFileSync(CLI_BIN, 'utf-8');
}

describe('bin/cli.js MCP fast-path gate', () => {
  it('only takes the fast path for a bare `mcp`/`mcp start`, not any extra args', () => {
    const src = readBin();

    // The old gate matched `mcp start --help`, `mcp start -t http -p 1234`,
    // etc. just as readily as a bare `mcp start` — length was never
    // checked beyond "at least 1". Guard against that shape reappearing:
    // any single boolean OR over cliArgs[0]/[1] with no length cap on the
    // 2-arg branch is exactly the old, broken condition.
    expect(src).not.toMatch(
      /cliArgs\.length >= 1 && cliArgs\[0\] === 'mcp' && \(cliArgs\.length === 1 \|\| cliArgs\[1\] === 'start'\)/,
    );

    // The fixed gate must reject a 3rd argument outright — assert the
    // exact-length shape is present for both the bare `mcp` and `mcp start`
    // cases (order-independent: written as a ternary in the real file).
    expect(src).toMatch(/cliArgs\.length === 1/);
    expect(src).toMatch(
      /cliArgs\.length === 2 && cliArgs\[0\] === 'mcp' && cliArgs\[1\] === 'start'/,
    );
  });

  it('writes a PID file compatible with MCPServerManager so `mcp status` can see the fast path', () => {
    const src = readBin();

    // Same record MCPServerManager.writePidFile() writes
    // (join(os.homedir(), '.monomind', 'mcp-servers', '<pid>.pid') plus the
    // .json sidecar) so a separate `mcp status`/`mcp health` process reads
    // what this path writes.
    expect(src).toMatch(/'\.monomind', 'mcp-servers'/);
    expect(src).toMatch(/`\$\{process\.pid\}\.pid`/);
    expect(src).toMatch(/cwd: pathResolve\(/);

    // Same O_CREAT|O_EXCL ('wx') + stale-file replace-on-EEXIST shape as
    // MCPServerManager.writePidFile(), so this path can't be tricked into
    // writing through a pre-staged symlink either.
    expect(src).toMatch(/flag:\s*'wx'/);
    expect(src).toMatch(/EEXIST/);

    // Cleanup must be registered on the synchronous 'exit' event (not just
    // the SIGINT/SIGTERM handlers) so a fast path killed by any means still
    // removes its PID file before the process actually exits.
    expect(src).toMatch(/process\.on\('exit'/);
  });
});

// The stdio loops a real client spawns (bare `mcp start`, and the
// `monomind-mcp` binary), driven over a pipe. Needs the built dist/.
type Reply = { id?: unknown; result?: any; error?: { code: number; message: string } };

const children: ReturnType<typeof spawn>[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

/** Send `lines` in one write; resolve once a reply with id `untilId` arrives. */
function converse(bin: string, args: string[], lines: unknown[], untilId: number) {
  const home = mkdtempSync(join(tmpdir(), 'mcp-fast-path-'));
  homes.push(home);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, MONOMIND_AUTO_UPDATE: 'false' };
  for (const x of ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) {
    env[x] = join(home, x);
  }
  const cwd = join(home, 'cwd');
  mkdirSync(cwd);
  const child = spawn(process.execPath, [bin, ...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let out = '';
  return new Promise<{ replies: Reply[]; alive: boolean }>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no reply ${untilId}; stdout: ${out}`)),
      30_000,
    );
    child.on('exit', (code) => reject(new Error(`exited ${code}; stdout: ${out}`)));
    child.stdout.on('data', (d) => {
      out += d;
      const replies = out
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as Reply);
      if (replies.some((r) => r.id === untilId)) {
        clearTimeout(timer);
        resolve({ replies, alive: child.exitCode === null && child.signalCode === null });
      }
    });
    child.stdin.write(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  });
}

const call = (id: number, params: unknown) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params,
});
const PING = { jsonrpc: '2.0', id: 99, method: 'ping' };

describe.each([
  ['bin/cli.js mcp start', CLI_BIN, ['mcp', 'start']],
  ['bin/mcp-server.js', MCP_SERVER_BIN, []],
])('%s stdio protocol', (_label, bin, args) => {
  it('passes an isError tool result through instead of re-encoding it', async () => {
    const { replies } = await converse(
      bin,
      args,
      [call(1, { name: 'pick', arguments: { task: 'x', top: 99 } })],
      1,
    );
    const result = replies[0].result;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain('"content"');
    expect(JSON.parse(result.content[0].text).error).toMatch(/top/);
  });

  it('answers null and [] with -32600 and keeps running', async () => {
    const { replies, alive } = await converse(bin, args, [null, [], PING], 99);
    expect(replies).toHaveLength(3);
    for (const r of replies.slice(0, 2)) {
      expect(r.id).toBeNull();
      expect(r.error?.code).toBe(-32600);
    }
    expect(replies[2]).toMatchObject({ id: 99, result: {} });
    expect(alive).toBe(true);
  });

  it('never replies to a notification or a client response', async () => {
    const { replies } = await converse(
      bin,
      args,
      [
        { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
        { jsonrpc: '2.0', method: 'notifications/roots/list_changed' },
        { jsonrpc: '2.0', id: 7, result: {} },
        PING,
      ],
      99,
    );
    expect(replies).toEqual([{ jsonrpc: '2.0', id: 99, result: {} }]);
  });

  it('reports a missing required argument as an isError result', async () => {
    const { replies } = await converse(bin, args, [call(1, { name: 'pick', arguments: {} })], 1);
    expect(replies[0].error).toBeUndefined();
    expect(replies[0].result.isError).toBe(true);
    expect(replies[0].result.content[0].text).toMatch(/missing required parameter: task/);
  });

  it('reports the installed package version in initialize', async () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf-8'));
    const { replies } = await converse(
      bin,
      args,
      [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }],
      1,
    );
    expect(replies[0].result.serverInfo.version).toBe(pkg.version);
  });

  it('rejects a non-string tool name with -32602', async () => {
    const { replies } = await converse(bin, args, [call(1, { name: 5 })], 1);
    expect(replies[0].error?.code).toBe(-32602);
  });
});
