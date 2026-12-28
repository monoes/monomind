/**
 * JSON-RPC message handling for the in-process stdio MCP server.
 * Split out of mcp-server.ts (MCPServerManager.handleMCPMessage); the dynamic
 * imports are kept dynamic on purpose.
 */

import { readFileSync } from 'node:fs';
import {
  clearSessionElicitation,
  elicitKnowledgeRemovePurge,
  elicitOrgSetDiffApproval,
  elicitPendingOrgQuestion,
  hasSessionElicitation,
  recordSessionElicitation,
  requestFormElicitation,
  resolveElicitationResponse,
  type SendJsonRpcRequest,
  supportsElicitationForm,
} from './mcp-elicitation.js';
import { trackRequest } from './mcp-tools/request-tracker.js';
import { isFailedResult } from './mcp-tools/result-failure.js';

export {
  clearSessionElicitation,
  elicitKnowledgeRemovePurge,
  elicitOrgSetDiffApproval,
  elicitPendingOrgQuestion,
  hasSessionElicitation,
  supportsElicitationForm,
};

import {
  isToolInToolsets,
  listToolsForToolsets,
  resolveEnvReadOnly,
  resolveEnvToolsets,
} from './mcp-toolsets.js';

let pkgVersion: string | undefined;
/** This package's version, from its package.json (from src/ and dist/src/ alike). */
export function packageVersion(): string {
  if (pkgVersion) return pkgVersion;
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
      if (pkg.name === '@monoes/monomindcli' && typeof pkg.version === 'string') {
        pkgVersion = pkg.version as string;
        return pkgVersion;
      }
    } catch {
      /* try the next level up */
    }
  }
  pkgVersion = '0.0.0';
  return pkgVersion;
}

/**
 * Recursively strip prototype-pollution keys from a JSON-RPC message before
 * downstream tool handlers consume it. Tool handlers commonly do shallow
 * merges like `{ ...defaults, ...input }`, which would propagate
 * `__proto__`/`constructor`/`prototype` payloads onto config objects.
 */
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export function sanitizeJsonRpcMessage(value: unknown, depth = 0): unknown {
  if (depth > 16) return null;
  if (Array.isArray(value)) return value.map((v) => sanitizeJsonRpcMessage(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
      out[k] = sanitizeJsonRpcMessage(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** What differs between the stdio entry points that share this handler. */
export interface MCPMessageOptions {
  /** serverInfo.version for initialize and server/discover (default: package.json's). */
  version?: string;
  /** `mcp start --tools`: the only tools listed and callable; 'all' or absent for no limit. */
  tools?: string[] | 'all';
  /** `mcp start --toolsets`: composable toolset filter (e.g. ['graph', 'memory', 'knowledge']). */
  toolsets?: string[] | 'default';
  /** `mcp start --read-only`: expose only read-only tools and reject mutating calls. */
  readOnly?: boolean;
  /** Side effect of `initialize`; defaults to joining the mesh. */
  onInitialize?: (params: Record<string, unknown>) => void;
  /** Outbound JSON-RPC request writer for server-initiated requests (e.g. `elicitation/create`). */
  sendRequest?: SendJsonRpcRequest;
  /** Timeout (ms) for interactive elicitation requests. */
  elicitationTimeoutMs?: number;
}

/**
 * Handle incoming MCP message
 */
export async function handleMCPMessage(
  raw: unknown,
  sessionId: string,
  options: MCPMessageOptions = {},
): Promise<{
  jsonrpc: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
} | null> {
  // A JSON-RPC message is an object; `null`, arrays (batches are not
  // supported) and primitives cannot carry an id, so the reply's id is null.
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const message = raw as {
    jsonrpc: string;
    id?: string | number;
    method?: string;
    params?: unknown;
  };
  const version = options.version ?? packageVersion();
  const allowed = Array.isArray(options.tools) ? options.tools : undefined;
  const activeToolsets = Array.isArray(options.toolsets) ? options.toolsets : resolveEnvToolsets();
  // `||`: the server manager's default `false` must not override the env switch.
  const readOnly = options.readOnly || resolveEnvReadOnly();
  const client = await import('./mcp-client.js');
  const { listMCPTools, callMCPTool, hasTool } = client;

  // A message without an id (a notification) or a client's response to us
  // never gets a reply.
  if (
    message.id === undefined ||
    (!message.method && ('result' in message || 'error' in message))
  ) {
    if (
      message.id !== undefined &&
      !message.method &&
      resolveElicitationResponse(
        sessionId,
        message as { id?: string | number; result?: unknown; error?: unknown },
      )
    ) {
      return null;
    }
    if (message.method === 'notifications/initialized') {
      console.error(
        `[${new Date().toISOString()}] INFO [monomind-mcp] (${sessionId}) Client initialized`,
      );
    } else {
      console.error(
        `[${new Date().toISOString()}] INFO [monomind-mcp] (${sessionId}) No reply to ${JSON.stringify(message.method ?? 'a response')}`,
      );
    }
    return null;
  }

  if (!message.method) {
    return {
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32600, message: 'Invalid Request: missing method' },
    };
  }

  const params = (message.params || {}) as Record<string, unknown>;

  try {
    const {
      checkRequestedVersion,
      buildDiscoverResult,
      isModernRequest,
      negotiateProtocolVersion,
      withCacheHints,
    } = await import('./mcp-tools/mcp-modern.js');
    const versionError = checkRequestedVersion(params);
    if (versionError) return { jsonrpc: '2.0', id: message.id, error: versionError };
    const modern = isModernRequest(params);
    const ok = <T extends object>(result: T) => ({
      jsonrpc: '2.0',
      id: message.id,
      result:
        modern && !('resultType' in result)
          ? { ...result, resultType: 'complete' as const }
          : result,
    });

    switch (message.method) {
      case 'server/discover':
        return ok(
          buildDiscoverResult(
            { name: 'monomind', version },
            {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
          ),
        );

      case 'initialize':
        recordSessionElicitation(sessionId, params.capabilities);
        if (options.onInitialize) options.onInitialize(params);
        else
          void import('./mcp-tools/mesh-tools.js').then((m) =>
            m.joinMeshAtStart((params.clientInfo as { name?: unknown } | undefined)?.name),
          );
        return ok({
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          serverInfo: { name: 'monomind', version },
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
        });

      case 'tools/list': {
        // An allowlist names tools outright, so non-core ones are listed too.
        let tools = allowed
          ? (await Promise.all(allowed.map((name) => client.getToolMetadata(name)))).filter(
              (t): t is NonNullable<typeof t> =>
                !!t &&
                !client.isToolDisabled(t.name) &&
                (!activeToolsets || isToolInToolsets(t.name, activeToolsets)),
            )
          : activeToolsets
            ? await listToolsForToolsets(activeToolsets)
            : await listMCPTools();
        if (readOnly) {
          tools = tools.filter((t) => t.annotations?.readOnlyHint === true);
        }
        return {
          jsonrpc: '2.0',
          id: message.id,
          result: withCacheHints({
            resultType: 'complete',
            tools: tools.map((tool) => ({
              name: tool.name,
              ...(tool.title ? { title: tool.title } : {}),
              description: tool.description,
              inputSchema: tool.inputSchema,
              ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
              ...(tool.annotations ? { annotations: tool.annotations } : {}),
            })),
          }),
        };
      }

      case 'tools/call': {
        // Strict boundary validation. Without this, `params.name` could be
        // an array/object (silently coerced) and `params.arguments` could be
        // an array (downstream `Object.keys` returns numeric indices).
        if (typeof params.name !== 'string') {
          return {
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32602, message: 'Invalid params.name: must be a string' },
          };
        }
        const rawArgs = (params as Record<string, unknown>).arguments;
        if (
          rawArgs !== undefined &&
          (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))
        ) {
          return {
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32602, message: 'Invalid params.arguments: must be an object' },
          };
        }
        const toolName = params.name;
        const toolParams = (rawArgs || {}) as Record<string, unknown>;

        // validateInput boundary: sanitize the incoming tool name.
        // This gates every MCP tool invocation (including path/write/command
        // tools), so invalid names are rejected before reaching tool handlers.
        {
          const { validateInput } = await import('./utils/input-guards.js');
          const check = validateInput(toolName, { type: 'string', maxLength: 200 });
          if (!check.valid) {
            return {
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32602, message: `Invalid tool name: ${check.error}` },
            };
          }
        }

        if (
          (allowed && !allowed.includes(toolName)) ||
          (activeToolsets && !isToolInToolsets(toolName, activeToolsets)) ||
          !(await hasTool(toolName))
        ) {
          return {
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: `Tool not found: ${toolName}` },
          };
        }

        const getMeta = async () =>
          'getToolMetadata' in client && typeof client.getToolMetadata === 'function'
            ? await client.getToolMetadata(toolName)
            : undefined;
        let toolMeta: Awaited<ReturnType<typeof getMeta>>;
        if (readOnly) {
          toolMeta = await getMeta();
          if (toolMeta?.annotations?.readOnlyHint !== true) {
            return {
              jsonrpc: '2.0',
              id: message.id,
              error: {
                code: -32601,
                message: `Tool '${toolName}' is not available in read-only mode`,
              },
            };
          }
        }

        const elicitCtx = {
          sessionId,
          sendRequest: options.sendRequest,
          timeoutMs: options.elicitationTimeoutMs,
        };

        // Capability-gated Form Mode confirmation for destructive `knowledge_remove --purge`.
        // (A global purge is refused by the tool itself: nothing to confirm.)
        if (
          toolName === 'knowledge_remove' &&
          toolParams.purge === true &&
          toolParams.global !== true
        ) {
          const pathArg = typeof toolParams.path === 'string' ? toolParams.path : '';
          const scopeArg = typeof toolParams.scope === 'string' ? toolParams.scope : undefined;
          const confirmation = await elicitKnowledgeRemovePurge(elicitCtx, {
            path: pathArg,
            scope: scopeArg,
          });
          if (confirmation.status === 'fallback') {
            return ok({
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    success: false,
                    requiresConfirmation: true,
                    fallback: confirmation.cliCommand,
                    message: confirmation.message,
                  }),
                },
              ],
              isError: true,
            });
          }
          if (confirmation.status !== 'confirmed') {
            return ok({
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    success: false,
                    cancelled: true,
                    reason: `knowledge_remove --purge ${confirmation.status} by user`,
                  }),
                },
              ],
              isError: false,
            });
          }
        }

        try {
          const callMeta = (params as Record<string, unknown>)._meta;
          const supportsElicitation = hasSessionElicitation(sessionId);
          const runTool = () =>
            callMCPTool(toolName, toolParams, {
              sessionId,
              supportsElicitation,
              ...(supportsElicitation && options.sendRequest
                ? {
                    elicit: (p: {
                      message: string;
                      requestedSchema: {
                        type: 'object';
                        properties: Record<string, unknown>;
                        required?: string[];
                      };
                    }) => requestFormElicitation(elicitCtx, p),
                  }
                : {}),
            });
          const result = process.env.MONOMIND_OTLP_ENDPOINT
            ? await (await import('./telemetry/otel-hooks.js')).traceMcpToolCall(
                toolName,
                toolParams,
                runTool,
                {
                  sessionId,
                  meta:
                    callMeta && typeof callMeta === 'object' && !Array.isArray(callMeta)
                      ? (callMeta as Record<string, unknown>)
                      : undefined,
                },
              )
            : await runTool();
          // A handler that returns {isError: true} or {success: false, error}
          // failed, even though it did not throw (#790).
          const failed = isFailedResult(result);
          trackRequest(toolName, !failed);
          // Handlers return MCPToolResult {content, isError, structuredContent?} — pass through directly.
          // Only wrap in a text envelope if the result is not already MCP-shaped.
          const isMcpResult =
            result !== null &&
            typeof result === 'object' &&
            'content' in (result as object) &&
            Array.isArray((result as any).content);
          if (!isMcpResult && !toolMeta) {
            toolMeta = await getMeta();
          }
          const structured =
            !isMcpResult &&
            toolMeta?.outputSchema &&
            result !== null &&
            typeof result === 'object' &&
            !Array.isArray(result)
              ? { structuredContent: result as Record<string, unknown> }
              : {};
          return ok(
            isMcpResult
              ? (result as Record<string, unknown>)
              : {
                  content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
                  ...structured,
                  ...(failed ? { isError: true } : {}),
                },
          );
        } catch (error) {
          trackRequest(toolName, false);
          const isValidationError =
            error instanceof Error &&
            error.name === 'MCPClientError' &&
            !(error as { cause?: unknown }).cause &&
            !error.message.startsWith('Failed to execute MCP tool ');
          const errMsg =
            process.env.NODE_ENV === 'production' && !isValidationError
              ? 'Tool execution failed'
              : error instanceof Error
                ? error.message
                : 'Tool execution failed';
          // A failed tool call (including a missing required argument) is a
          // tool result the model must see, not a protocol error (MCP spec).
          return ok({ content: [{ type: 'text', text: errMsg }], isError: true });
        }
      }

      case 'resources/list':
      case 'resources/templates/list':
      case 'resources/read': {
        // GLU-07: one implementation, shared with bin/cli.js's fast path and
        // bin/mcp-server.js, so every stdio entry point serves the same
        // resources — the code graph AND the capture library.
        const { handleResourceMethod } = await import('./mcp-tools/resource-router.js');
        const handled = await handleResourceMethod(message.method, params);
        if (!handled) {
          return {
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: `Method not found: ${message.method}` },
          };
        }
        if ('result' in handled && handled.result && typeof handled.result === 'object') {
          return ok(handled.result as Record<string, unknown>);
        }
        return { jsonrpc: '2.0', id: message.id, ...handled };
      }

      case 'notifications/initialized':
        // Client notification - no response needed
        console.error(
          `[${new Date().toISOString()}] INFO [monomind-mcp] (${sessionId}) Client initialized`,
        );
        return null;

      case 'ping':
        return ok({});

      default:
        return {
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Method not found: ${message.method}` },
        };
    }
  } catch (error) {
    // Log-injection defense: caller-controlled `message.method` may contain
    // newlines, ANSI escapes, or other control bytes that forge log lines.
    // JSON.stringify quotes the string and escapes control chars.
    const safeMethod = JSON.stringify(message.method);
    const errMsg = error instanceof Error ? error.message : String(error);
    console.error(
      `[${new Date().toISOString()}] ERROR [monomind-mcp] Error handling ${safeMethod}: ${errMsg.replace(/[\r\n]/g, ' ')}`,
    );
    // Sanitize outgoing error messages — internal Error.message often
    // contains absolute paths or partial secrets. In production return a
    // generic message; in dev/debug return the full message for triage.
    const isProd = process.env.NODE_ENV === 'production';
    const outMessage =
      error instanceof Error ? (isProd ? 'Internal error' : error.message) : 'Internal error';
    return {
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32603, message: outMessage },
    };
  }
}
