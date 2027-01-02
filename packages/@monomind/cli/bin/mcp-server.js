#!/usr/bin/env node
/**
 * @monomind/cli - MCP Server Entry Point
 *
 * Direct stdio MCP server for Claude Code integration.
 * This entry point handles stdin/stdout directly for MCP protocol
 * without any CLI formatting output that would corrupt the protocol.
 */

import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { checkNodeEngineFloor, formatNodeVersionMessage } from '../dist/src/utils/node-version.mjs';

const nodeCheck = checkNodeEngineFloor();
if (!nodeCheck.ok) {
  console.error(
    `[monomind-mcp] ${formatNodeVersionMessage(nodeCheck, 'to run the MCP server (requires native module better-sqlite3)')}`,
  );
  process.exit(1);
}

const { registerStandaloneStdioServer } = await import('../dist/src/mcp-server.js');
const { handleMCPMessage, sanitizeJsonRpcMessage } = await import(
  '../dist/src/mcp-stdio-handler.js'
);

// Read version from package.json instead of hardcoding (prevents stale
// version drift between bin entry and the published package), as bin/cli.js does.
let VERSION = '0.0.0';
try {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
  if (typeof pkg.version === 'string') VERSION = pkg.version;
} catch { /* fall back to 0.0.0 */ }
const sessionId = `mcp-${Date.now()}-${randomUUID().slice(0, 8)}`;

// Log to stderr (doesn't corrupt stdout for MCP protocol)
console.error(
  `[${new Date().toISOString()}] INFO [monomind-mcp] (${sessionId}) Starting in stdio mode`
);
console.error(JSON.stringify({
  arch: process.arch,
  mode: 'mcp-stdio',
  nodeVersion: process.version,
  pid: process.pid,
  platform: process.platform,
  protocol: 'stdio',
  sessionId,
  version: VERSION,
}));

// Handle stdin messages
let buffer = '';

process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
  buffer += chunk;

  // Process complete JSON messages (newline-delimited)
  let lines = buffer.split('\n');
  buffer = lines.pop() || ''; // Keep incomplete line in buffer

  for (const line of lines) {
    if (line.trim()) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        console.log(JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }));
        continue;
      }
      try {
        const response = await handleMessage(parsed);
        if (response) {
          console.log(JSON.stringify(response));
        }
      } catch (error) {
        console.error(
          `[${new Date().toISOString()}] ERROR [monomind-mcp] handler error:`,
          error instanceof Error ? error.message : String(error)
        );
        console.log(JSON.stringify({
          jsonrpc: '2.0',
          id: parsed?.id ?? null,
          error: { code: -32603, message: error instanceof Error ? error.message : 'Internal error' },
        }));
      }
    }
  }
});

registerStandaloneStdioServer();

process.stdin.on('end', () => {
  console.error(
    `[${new Date().toISOString()}] INFO [monomind-mcp] (${sessionId}) stdin closed, shutting down...`
  );
  process.exit(0);
});

// Handle process termination
process.on('SIGINT', () => {
  console.error(`[${new Date().toISOString()}] INFO [monomind-mcp] Received SIGINT`);
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.error(`[${new Date().toISOString()}] INFO [monomind-mcp] Received SIGTERM`);
  process.exit(0);
});

/**
 * Handle MCP message — one implementation of the protocol for every stdio
 * entry point (src/mcp-stdio-handler.ts), after stripping prototype-pollution
 * keys at this boundary.
 */
function handleMessage(message) {
  return handleMCPMessage(sanitizeJsonRpcMessage(message), sessionId, {
    version: VERSION,
    onInitialize: setProjectRootFromInitialize,
    sendRequest: (req) => console.log(JSON.stringify(req)),
  });
}

/** The client's first workspace root becomes the project root (MONOMIND_CWD). */
function setProjectRootFromInitialize(params) {
  const roots = params.roots ?? params.workspaceFolders ?? [];
  if (roots.length > 0 && !process.env.MONOMIND_CWD) {
    const rootUri = typeof roots[0] === 'string' ? roots[0] : (roots[0].uri ?? roots[0].path ?? '');
    const rootPath = rootUri.startsWith('file://') ? decodeURIComponent(rootUri.slice(7)) : rootUri;
    if (rootPath) {
      process.env.MONOMIND_CWD = rootPath;
      console.error(`[${new Date().toISOString()}] INFO [monomind-mcp] Project root set to ${rootPath}`);
    }
  }
}
