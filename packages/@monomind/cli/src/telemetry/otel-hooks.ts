// packages/@monomind/cli/src/telemetry/otel-hooks.ts
// OpenTelemetry GenAI tracing wrappers for MCP tools/call and CLI hook lifecycle.
// Zero overhead when MONOMIND_OTLP_ENDPOINT is unset.

import { redactSecrets } from '../orgrt/policy-secrets.js';
import {
  createChildContext,
  extractTraceparentFromMcpMeta,
  readTraceparentFromEnv,
} from './otel-context.js';
import {
  getSharedOtelExporter,
  isOtelEnabled,
  msToUnixNano,
  type OtlpSpanExporter,
  shouldCaptureContent,
  toOtlpAttributes,
} from './otel-exporter.js';

const MAX_CAPTURED_CHARS = 4_096;

function safeSerialize(value: unknown): string | undefined {
  try {
    const json = typeof value === 'string' ? value : JSON.stringify(value);
    if (!json) return undefined;
    const raw = redactSecrets(json); // before truncating, so a cut-off token can't leak
    return raw.length > MAX_CAPTURED_CHARS ? `${raw.slice(0, MAX_CAPTURED_CHARS)}…` : raw;
  } catch {
    return undefined;
  }
}

export interface TraceMcpToolOptions {
  sessionId?: string;
  meta?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  exporter?: OtlpSpanExporter;
}

/**
 * Trace an MCP `tools/call` invocation with GenAI semantic convention attributes.
 * When MONOMIND_OTLP_ENDPOINT is unset (and no explicit exporter is passed),
 * invokes `fn()` directly with zero allocation or network overhead.
 */
export async function traceMcpToolCall<T>(
  toolName: string,
  toolParams: Record<string, unknown>,
  fn: () => Promise<T>,
  opts?: TraceMcpToolOptions,
): Promise<T> {
  const env = opts?.env ?? process.env;
  if (!opts?.exporter && !isOtelEnabled(env)) {
    return fn();
  }
  const exporter = opts?.exporter ?? getSharedOtelExporter(env);
  if (!exporter?.enabled) {
    return fn();
  }

  const parent =
    extractTraceparentFromMcpMeta(opts?.meta ? { _meta: opts.meta } : toolParams) ??
    readTraceparentFromEnv(env);
  const ctx = createChildContext(parent);
  const capture = shouldCaptureContent(env);
  const startMs = Date.now();

  try {
    const result = await fn();
    const endMs = Date.now();
    const isError =
      result !== null &&
      typeof result === 'object' &&
      (result as { isError?: unknown }).isError === true;

    exporter.record({
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      ...(ctx.parentSpanId ? { parentSpanId: ctx.parentSpanId } : {}),
      name: `execute_tool ${toolName}`,
      kind: 2, // SERVER
      startTimeUnixNano: msToUnixNano(startMs),
      endTimeUnixNano: msToUnixNano(Math.max(endMs, startMs)),
      attributes: toOtlpAttributes({
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.system': 'monomind.mcp',
        'gen_ai.tool.name': toolName,
        ...(opts?.sessionId ? { 'mcp.session.id': opts.sessionId } : {}),
        ...(capture ? { 'gen_ai.tool.call.arguments': safeSerialize(toolParams) } : {}),
        ...(capture ? { 'gen_ai.tool.call.result': safeSerialize(result) } : {}),
      }),
      status: isError ? { code: 2, message: 'tool returned isError' } : { code: 1 },
    });
    return result;
  } catch (err) {
    const endMs = Date.now();
    const message = err instanceof Error ? err.message : String(err);
    exporter.record({
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      ...(ctx.parentSpanId ? { parentSpanId: ctx.parentSpanId } : {}),
      name: `execute_tool ${toolName}`,
      kind: 2,
      startTimeUnixNano: msToUnixNano(startMs),
      endTimeUnixNano: msToUnixNano(Math.max(endMs, startMs)),
      attributes: toOtlpAttributes({
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.system': 'monomind.mcp',
        'gen_ai.tool.name': toolName,
        ...(opts?.sessionId ? { 'mcp.session.id': opts.sessionId } : {}),
        ...(capture ? { 'gen_ai.tool.call.arguments': safeSerialize(toolParams) } : {}),
      }),
      status: { code: 2, message: capture ? redactSecrets(message) : 'tool execution failed' },
    });
    throw err;
  }
}

export interface TraceHookOptions {
  flags?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  exporter?: OtlpSpanExporter;
  /** Flush before returning (default true, since hooks are short-lived CLI processes). */
  flushOnFinish?: boolean;
}

/**
 * Trace a CLI hook lifecycle execution (`monomind hooks <subcommand>`).
 * Zero overhead when MONOMIND_OTLP_ENDPOINT is unset.
 */
export async function traceHookExecution<T>(
  hookName: string,
  fn: () => Promise<T>,
  opts?: TraceHookOptions,
): Promise<T> {
  const env = opts?.env ?? process.env;
  if (!opts?.exporter && !isOtelEnabled(env)) {
    return fn();
  }
  const exporter = opts?.exporter ?? getSharedOtelExporter(env);
  if (!exporter?.enabled) {
    return fn();
  }

  const parent = readTraceparentFromEnv(env);
  const ctx = createChildContext(parent);
  const capture = shouldCaptureContent(env);
  const startMs = Date.now();
  const flushOnFinish = opts?.flushOnFinish !== false;

  const finish = async (): Promise<void> => {
    if (!flushOnFinish) return;
    await Promise.race([
      exporter.flush(),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2_000);
        (t as { unref?: () => void }).unref?.();
      }),
    ]);
  };

  try {
    const result = await fn();
    const endMs = Date.now();
    const failed =
      result !== null &&
      typeof result === 'object' &&
      'success' in (result as object) &&
      (result as { success?: unknown }).success === false;

    exporter.record({
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      ...(ctx.parentSpanId ? { parentSpanId: ctx.parentSpanId } : {}),
      name: `hook.${hookName}`,
      kind: 1, // INTERNAL
      startTimeUnixNano: msToUnixNano(startMs),
      endTimeUnixNano: msToUnixNano(Math.max(endMs, startMs)),
      attributes: toOtlpAttributes({
        'gen_ai.operation.name': 'hook',
        'gen_ai.system': 'monomind.hooks',
        'monomind.hook.name': hookName,
        ...(capture && opts?.flags ? { 'monomind.hook.flags': safeSerialize(opts.flags) } : {}),
      }),
      status: failed ? { code: 2, message: 'hook returned failure' } : { code: 1 },
    });
    await finish();
    return result;
  } catch (err) {
    const endMs = Date.now();
    const message = err instanceof Error ? err.message : String(err);
    exporter.record({
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      ...(ctx.parentSpanId ? { parentSpanId: ctx.parentSpanId } : {}),
      name: `hook.${hookName}`,
      kind: 1,
      startTimeUnixNano: msToUnixNano(startMs),
      endTimeUnixNano: msToUnixNano(Math.max(endMs, startMs)),
      attributes: toOtlpAttributes({
        'gen_ai.operation.name': 'hook',
        'gen_ai.system': 'monomind.hooks',
        'monomind.hook.name': hookName,
      }),
      status: { code: 2, message: capture ? redactSecrets(message) : 'hook execution failed' },
    });
    await finish();
    throw err;
  }
}
