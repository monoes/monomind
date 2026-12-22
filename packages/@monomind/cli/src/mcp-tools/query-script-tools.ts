/**
 * Opt-in read-only MCP tool `monomind_query_script` (Opportunity 7).
 *
 * Runs a short agent-authored JS snippet inside a fresh disposable child
 * process (no fs/network access, empty env, 2 s CPU/wall cap, 4 KB output cap)
 * with typed read-only helpers over Monograph, Second Brain, and Memory KG.
 *
 * Off by default: requires `MONOMIND_MCP_QUERY_SCRIPT=1` or
 * `MONOMIND_MCP_TOOLSETS=query-script` (or `codemode`).
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  getGlobalBrainDir,
  getDbPath as getMemoryStoreDir,
} from '../memory/memory-bridge-paths.js';
import { locateIndex } from './monograph/index-location.js';
import {
  DEFAULT_TIMEOUT_MS,
  isQueryScriptEnabled,
  MAX_CODE_BYTES,
  MAX_HELPER_CALLS,
  MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_MS,
  QUERY_SCRIPT_TOOL_NAME,
  type QueryScriptResult,
  type QueryScriptRunOptions,
  type QueryScriptWorkerData,
  type QueryScriptWorkerMessage,
} from './query-script-types.js';
import { getProjectCwd, type MCPTool, type MCPToolResult } from './types.js';

export type {
  MemoryKgSearchSummary,
  MonographImpactSummary,
  MonographSearchHit,
  MonographSymbolRef,
  MonographTestHit,
  QueryScriptResult,
  QueryScriptRunOptions,
  SecondBrainHit,
} from './query-script-types.js';
export {
  DEFAULT_TIMEOUT_MS,
  isQueryScriptEnabled,
  MAX_CODE_BYTES,
  MAX_HELPER_CALLS,
  MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_MS,
  QUERY_SCRIPT_TOOL_NAME,
} from './query-script-types.js';

function resolveDefaultPaths(cwd: string): {
  monographDbPath: string | null;
  memoryDbPath: string | null;
  globalBrainDbPath: string | null;
} {
  const mgLoc = locateIndex(cwd);
  const monographDbPath = mgLoc?.dbPath ?? null;

  const memCandidate = join(getMemoryStoreDir(), 'memory.db');
  const memoryDbPath = existsSync(memCandidate) ? memCandidate : null;

  const globalCandidate = join(getGlobalBrainDir(), 'memory.db');
  const globalBrainDbPath = existsSync(globalCandidate) ? globalCandidate : null;

  return { monographDbPath, memoryDbPath, globalBrainDbPath };
}

/**
 * A child rather than a worker thread: a V8 fatal error or memory blow-up then
 * kills only the child, not the MCP server.
 */
const CHILD_FLAGS = [
  '--experimental-vm-modules',
  '--no-warnings',
  '--max-old-space-size=64',
  '--max-semi-space-size=8',
];

/** Error text is script-controlled, so it is capped like the output. */
const MAX_ERROR_CHARS = 1_000;

function childConfig(): { args: string[]; env: Record<string, string> } {
  const fromSource = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(
    new URL(`./query-script-worker.${fromSource ? 'ts' : 'js'}`, import.meta.url),
  );
  if (!fromSource) {
    return { args: [...CHILD_FLAGS, entry], env: {} };
  }
  const tsx = pathToFileURL(
    join(createRequire(import.meta.url).resolve('tsx/package.json'), '..', 'dist/loader.mjs'),
  ).href;
  const env: Record<string, string> = {};
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  return { args: [...CHILD_FLAGS, '--import', tsx, entry], env };
}

/**
 * Execute `code` in a fresh child process with read-only SQLite
 * helpers and hard CPU, memory, and output caps.
 */
export async function runQueryScript(
  code: string,
  options: QueryScriptRunOptions = {},
): Promise<QueryScriptResult> {
  const startedAt = Date.now();
  if (typeof code !== 'string' || !code.trim()) {
    return { ok: false, durationMs: 0, error: 'code must be a non-empty string' };
  }
  const codeBytes = Buffer.byteLength(code, 'utf8');
  if (codeBytes > MAX_CODE_BYTES) {
    return {
      ok: false,
      durationMs: 0,
      error: `Script size (${codeBytes} bytes) exceeds maximum allowed length (${MAX_CODE_BYTES} bytes)`,
    };
  }

  const rawTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(Math.floor(rawTimeout), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS;

  const rawMaxOut = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const maxOutputBytes =
    typeof rawMaxOut === 'number' && Number.isFinite(rawMaxOut) && rawMaxOut > 0
      ? Math.min(Math.floor(rawMaxOut), MAX_OUTPUT_BYTES)
      : MAX_OUTPUT_BYTES;

  const cwd = options.cwd ?? getProjectCwd();
  const defaults =
    options.monographDbPath === undefined ||
    options.memoryDbPath === undefined ||
    options.globalBrainDbPath === undefined
      ? resolveDefaultPaths(cwd)
      : { monographDbPath: null, memoryDbPath: null, globalBrainDbPath: null };

  const workerData: QueryScriptWorkerData = {
    code,
    monographDbPath:
      options.monographDbPath !== undefined ? options.monographDbPath : defaults.monographDbPath,
    memoryDbPath: options.memoryDbPath !== undefined ? options.memoryDbPath : defaults.memoryDbPath,
    globalBrainDbPath:
      options.globalBrainDbPath !== undefined
        ? options.globalBrainDbPath
        : defaults.globalBrainDbPath,
    timeoutMs,
    maxOutputBytes,
    maxHelperCalls: MAX_HELPER_CALLS,
  };

  const { args, env } = childConfig();

  return await new Promise<QueryScriptResult>((resolve) => {
    let settled = false;
    let execTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: QueryScriptResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      if (execTimer) clearTimeout(execTimer);
      child.kill('SIGKILL');
      resolve(result.error ? { ...result, error: result.error.slice(0, MAX_ERROR_CHARS) } : result);
    };

    // stdio is discarded so nothing in the child can touch the MCP protocol stream.
    const child = spawn(process.execPath, args, {
      env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });

    // Safety cap if the child hangs during module load.
    const startupTimer = setTimeout(() => {
      finish({
        ok: false,
        durationMs: Date.now() - startedAt,
        error: 'Query script process failed to start within startup timeout',
      });
    }, 10_000);

    child.on('message', (raw) => {
      const msg = raw as QueryScriptWorkerMessage;
      if (msg && 'ready' in msg && msg.ready) {
        clearTimeout(startupTimer);
        // Hard process kill on CPU/wall timeout (also stops async microtask
        // loops and unresolved promises that vm.Script's sync timeout cannot break).
        execTimer = setTimeout(() => {
          finish({
            ok: false,
            durationMs: Date.now() - startedAt,
            error: `Query script timed out after ${timeoutMs}ms CPU/wall cap`,
          });
        }, timeoutMs + 50);
        return;
      }

      const reply = msg as Exclude<QueryScriptWorkerMessage, { ready: true }>;
      const durationMs = Date.now() - startedAt;
      if (!reply?.ok) {
        finish({
          ok: false,
          durationMs,
          helperCalls: reply?.helperCalls,
          error: reply?.error ?? 'Query script failed',
        });
        return;
      }
      const rawJson = typeof reply.json === 'string' ? reply.json : 'null';
      const bytes = Buffer.byteLength(rawJson, 'utf8');
      if (bytes > maxOutputBytes) {
        finish({
          ok: false,
          durationMs,
          helperCalls: reply.helperCalls,
          error: `Output exceeds ${maxOutputBytes}-byte (4 KB) cap (${bytes} bytes)`,
        });
        return;
      }
      try {
        const data = JSON.parse(rawJson) as unknown;
        finish({
          ok: true,
          data,
          rawJson,
          bytes,
          durationMs,
          helperCalls: reply.helperCalls,
        });
      } catch {
        finish({
          ok: false,
          durationMs,
          helperCalls: reply.helperCalls,
          error: 'Failed to parse JSON output from query script',
        });
      }
    });

    child.on('error', (err) => {
      finish({ ok: false, durationMs: Date.now() - startedAt, error: err.message });
    });

    child.once('exit', (exitCode, signal) => {
      finish({
        ok: false,
        durationMs: Date.now() - startedAt,
        error: `Query script process exited unexpectedly (${signal ?? `code ${exitCode}`}): out of memory or fatal script error`,
      });
    });

    child.send(workerData, (err) => {
      if (err) finish({ ok: false, durationMs: Date.now() - startedAt, error: err.message });
    });
  });
}

export const monomindQueryScriptTool: MCPTool = {
  name: QUERY_SCRIPT_TOOL_NAME,
  category: 'monomind',
  annotations: { readOnlyHint: true, openWorldHint: false },
  tags: ['query', 'script', 'codemode', 'monograph', 'knowledge', 'kg'],
  description:
    'Opt-in read-only sandboxed JS query composer (no fs/network, 2s CPU cap, 4 KB output cap). ' +
    'Run multi-hop queries locally and `return` a compact JSON value. ' +
    'Globals: monograph.{search(q, opts?), callers(target, opts?), callees(target, opts?), tests(target, opts?), impact(target, opts?)}, ' +
    'secondBrain.searchDocs(q, opts?) (alias searchDocs), kg.search(q, opts?) (alias searchKg). ' +
    'Disabled unless MONOMIND_MCP_QUERY_SCRIPT=1 or MONOMIND_MCP_TOOLSETS includes query-script.',
  inputSchema: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description:
          'JavaScript function body that calls the read-only helpers and ends with `return <jsonValue>;` (max 16 KB).',
      },
      timeoutMs: {
        type: 'number',
        description: 'Optional CPU/wall timeout in milliseconds (default 2000, max 2000).',
      },
    },
    required: ['code'],
  },
  handler: async (input): Promise<MCPToolResult> => {
    if (!isQueryScriptEnabled(process.env)) {
      return {
        content: [
          {
            type: 'text',
            text:
              `${QUERY_SCRIPT_TOOL_NAME} is disabled by default. ` +
              'Set MONOMIND_MCP_QUERY_SCRIPT=1 or include "query-script" in MONOMIND_MCP_TOOLSETS to enable it.',
          },
        ],
        isError: true,
      };
    }

    const code = typeof input.code === 'string' ? input.code : '';
    const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined;
    const result = await runQueryScript(code, { timeoutMs });

    if (!result.ok) {
      return {
        content: [{ type: 'text', text: result.error ?? 'Query script failed' }],
        isError: true,
      };
    }

    return {
      content: [{ type: 'text', text: result.rawJson ?? 'null' }],
    };
  },
};
