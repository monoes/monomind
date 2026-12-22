// packages/@monomind/cli/src/orgrt/otel-bus.ts
// Opt-in OpenTelemetry GenAI (gen_ai.*) subscriber for OrgBus.
// Zero overhead when MONOMIND_OTLP_ENDPOINT is unset.

import {
  createChildContext,
  extractTraceparentFromEnvelope,
  formatTraceparent,
  parseTraceparent,
  readTraceparentFromEnv,
  type TraceContext,
} from '../telemetry/otel-context.js';
import {
  isOtelEnabled,
  msToUnixNano,
  OtlpSpanExporter,
  shouldCaptureContent,
  toOtlpAttributes,
} from '../telemetry/otel-exporter.js';
import type { OrgBus } from './bus.js';
import { redactSecrets } from './policy-secrets.js';
import type { BusEvent } from './types.js';

const MAX_CAPTURED_CHARS = 4_096;

/** Redact, then bound: every captured body goes through here. */
function clip(raw: string): string {
  const text = redactSecrets(raw);
  return text.length > MAX_CAPTURED_CHARS ? `${text.slice(0, MAX_CAPTURED_CHARS)}…` : text;
}

function safeJson(val: unknown): string | undefined {
  try {
    const s = typeof val === 'string' ? val : JSON.stringify(val);
    return s ? clip(s) : undefined;
  } catch {
    return undefined;
  }
}

export interface OtelBusOptions {
  exporter?: OtlpSpanExporter;
  env?: NodeJS.ProcessEnv;
  parentTraceparent?: string;
  roleModels?: Record<string, string>;
}

export interface OtelBusHandle {
  readonly traceContext: TraceContext;
  /** Get the current W3C traceparent for a role (for stamping outbound org_send envelopes). */
  getRoleTraceparent(role: string): string;
  /** Name the model a role's session runs on (usage events don't carry it). */
  setRoleModel(role: string, model: string | undefined): void;
  /** Record a W3C traceparent extracted from an inbound org_send envelope for a role. */
  recordEnvelopeTraceparent(role: string, body: string): void;
  /** Flush queued spans to the OTLP receiver. */
  flush(): Promise<void>;
  /** Shutdown timer and flush remaining spans (bounded timeout for clean org stop). */
  settle(timeoutMs?: number): Promise<void>;
  /** Unsubscribe from OrgBus. */
  unsubscribe(): void;
}

interface PendingToolSpan {
  startMs: number;
  tool: string;
  from?: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  input?: unknown;
}

/**
 * Subscribe an OTLP/HTTP JSON GenAI tracer to `bus`.
 * Returns `null` immediately (without subscribing) when MONOMIND_OTLP_ENDPOINT is unset
 * and no explicit exporter is provided.
 */
export function attachOtelBusSubscriber(bus: OrgBus, opts?: OtelBusOptions): OtelBusHandle | null {
  const env = opts?.env ?? process.env;
  if (!opts?.exporter && !isOtelEnabled(env)) {
    return null;
  }

  const ownsExporter = !opts?.exporter;
  const exporter =
    opts?.exporter ??
    new OtlpSpanExporter({
      endpoint: env.MONOMIND_OTLP_ENDPOINT,
      headers: env.MONOMIND_OTLP_HEADERS,
      env: opts?.env,
    });
  if (!exporter.enabled) return null;

  const capture = shouldCaptureContent(env);
  const parent = parseTraceparent(opts?.parentTraceparent) ?? readTraceparentFromEnv(env);
  const rootCtx = createChildContext(parent);
  const roleTraces = new Map<string, TraceContext>();
  const pendingTools = new Map<string, PendingToolSpan>();
  const roleModels: Record<string, string> = { ...opts?.roleModels };
  const startedMs = Date.now();
  let rootRecorded = false;

  // Every other span descends from this one, so it has to be exported too.
  const recordRoot = (): void => {
    if (rootRecorded) return;
    rootRecorded = true;
    exporter.record({
      traceId: rootCtx.traceId,
      spanId: rootCtx.spanId,
      ...(rootCtx.parentSpanId ? { parentSpanId: rootCtx.parentSpanId } : {}),
      name: `org.run ${bus.org}`,
      kind: 1,
      startTimeUnixNano: msToUnixNano(startedMs),
      endTimeUnixNano: msToUnixNano(Date.now()),
      attributes: toOtlpAttributes({
        'monomind.org': bus.org,
        'monomind.run': bus.run,
        'gen_ai.operation.name': 'invoke_workflow',
      }),
      status: { code: 1 },
    });
  };

  const getRoleCtx = (role?: string): TraceContext => {
    if (role) {
      const existing = roleTraces.get(role);
      if (existing) return existing;
    }
    return rootCtx;
  };

  const baseAttrs = (e: BusEvent): Record<string, string | number | boolean | undefined> => ({
    'monomind.org': e.org,
    'monomind.run': e.run,
    ...(e.from ? { 'gen_ai.agent.name': e.from } : {}),
  });

  const handleUsage = (e: BusEvent): void => {
    const d = (e.data ?? {}) as Record<string, unknown>;
    const child = createChildContext(getRoleCtx(e.from));
    const model =
      (typeof d.model === 'string' && d.model) || (e.from ? roleModels[e.from] : undefined);
    const durationMs =
      typeof e.traceDurationMs === 'number' && Number.isFinite(e.traceDurationMs)
        ? Math.max(0, e.traceDurationMs)
        : 0;
    const endMs = e.ts;
    const startMs = Math.max(0, endMs - durationMs);

    exporter.record({
      traceId: child.traceId,
      spanId: child.spanId,
      ...(child.parentSpanId ? { parentSpanId: child.parentSpanId } : {}),
      name: model ? `chat ${model}` : 'chat',
      kind: 3, // CLIENT
      startTimeUnixNano: msToUnixNano(startMs),
      endTimeUnixNano: msToUnixNano(endMs),
      attributes: toOtlpAttributes({
        ...baseAttrs(e),
        'gen_ai.operation.name': 'chat',
        ...(model ? { 'gen_ai.request.model': model, 'gen_ai.response.model': model } : {}),
        'gen_ai.usage.input_tokens': typeof d.tokens_in === 'number' ? d.tokens_in : undefined,
        'gen_ai.usage.output_tokens': typeof d.tokens_out === 'number' ? d.tokens_out : undefined,
        'gen_ai.usage.cache_read.input_tokens':
          typeof d.cache_read === 'number' ? d.cache_read : undefined,
        'gen_ai.usage.cache_creation.input_tokens':
          typeof d.cache_creation === 'number' ? d.cache_creation : undefined,
        'gen_ai.usage.total_tokens': typeof d.tokens === 'number' ? d.tokens : undefined,
        'gen_ai.usage.cost_usd':
          typeof d.cost_usd === 'number' && Number.isFinite(d.cost_usd) ? d.cost_usd : undefined,
        ...(typeof d.subtype === 'string' ? { 'monomind.usage.subtype': d.subtype } : {}),
      }),
      status: { code: 1 },
    });
  };

  const handleTool = (e: BusEvent): void => {
    const d = (e.data ?? {}) as Record<string, unknown>;
    const toolName = e.tool ?? 'unknown';
    const callId = typeof d.call_id === 'string' ? d.call_id : undefined;
    const child = createChildContext(getRoleCtx(e.from));

    if (callId && e.decision !== 'deny') {
      pendingTools.set(callId, {
        startMs: e.ts,
        tool: toolName,
        from: e.from,
        traceId: child.traceId,
        spanId: child.spanId,
        parentSpanId: child.parentSpanId,
        input: d.input,
      });
      return;
    }

    exporter.record({
      traceId: child.traceId,
      spanId: child.spanId,
      ...(child.parentSpanId ? { parentSpanId: child.parentSpanId } : {}),
      name: `execute_tool ${toolName}`,
      kind: 1, // INTERNAL
      startTimeUnixNano: msToUnixNano(e.ts),
      endTimeUnixNano: msToUnixNano(e.ts),
      attributes: toOtlpAttributes({
        ...baseAttrs(e),
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': toolName,
        ...(callId ? { 'gen_ai.tool.call.id': callId } : {}),
        ...(e.decision ? { 'monomind.tool.decision': e.decision } : {}),
        ...(capture && e.reason ? { 'monomind.tool.reason': clip(e.reason) } : {}),
        ...(capture && d.input !== undefined
          ? { 'gen_ai.tool.call.arguments': safeJson(d.input) }
          : {}),
      }),
      status: e.decision === 'deny' ? { code: 2, message: 'denied' } : { code: 1 },
    });
  };

  const handleToolResult = (e: BusEvent): void => {
    const d = (e.data ?? {}) as Record<string, unknown>;
    const callId = typeof d.call_id === 'string' ? d.call_id : undefined;
    const pending = callId ? pendingTools.get(callId) : undefined;
    if (callId && pending) pendingTools.delete(callId);

    const toolName = e.tool ?? pending?.tool ?? 'unknown';
    const ok = d.ok !== false;
    const durationMs =
      typeof d.duration_ms === 'number' && Number.isFinite(d.duration_ms)
        ? Math.max(0, d.duration_ms)
        : 0;
    const endMs = e.ts;
    const startMs = pending ? pending.startMs : Math.max(0, endMs - durationMs);
    const child = pending
      ? {
          traceId: pending.traceId,
          spanId: pending.spanId,
          parentSpanId: pending.parentSpanId,
        }
      : createChildContext(getRoleCtx(e.from));

    exporter.record({
      traceId: child.traceId,
      spanId: child.spanId,
      ...(child.parentSpanId ? { parentSpanId: child.parentSpanId } : {}),
      name: `execute_tool ${toolName}`,
      kind: 1,
      startTimeUnixNano: msToUnixNano(startMs),
      endTimeUnixNano: msToUnixNano(Math.max(endMs, startMs)),
      attributes: toOtlpAttributes({
        ...baseAttrs(e),
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': toolName,
        ...(callId ? { 'gen_ai.tool.call.id': callId } : {}),
        ...(capture && pending?.input !== undefined
          ? { 'gen_ai.tool.call.arguments': safeJson(pending.input) }
          : {}),
        ...(capture && typeof d.output === 'string'
          ? { 'gen_ai.tool.call.result': clip(d.output) }
          : {}),
      }),
      status: ok ? { code: 1 } : { code: 2, message: 'tool failed' },
    });
  };

  const handleMessage = (e: BusEvent): void => {
    const envelopeCtx = extractTraceparentFromEnvelope(e.msg);
    const parentCtx = envelopeCtx ?? getRoleCtx(e.from);
    const child = createChildContext(parentCtx);

    if (e.to) {
      // Cross-org recipients are `org:role`; role traces are keyed by role.
      roleTraces.set(e.to.startsWith(`${e.org}:`) ? e.to.slice(e.org.length + 1) : e.to, {
        traceId: child.traceId,
        spanId: child.spanId,
        traceFlags: child.traceFlags,
      });
    }

    exporter.record({
      traceId: child.traceId,
      spanId: child.spanId,
      ...(child.parentSpanId ? { parentSpanId: child.parentSpanId } : {}),
      name: e.type === 'xorg' ? 'org.xorg_send' : 'org.send',
      kind: 4, // PRODUCER
      startTimeUnixNano: msToUnixNano(e.ts),
      endTimeUnixNano: msToUnixNano(e.ts),
      attributes: toOtlpAttributes({
        ...baseAttrs(e),
        'gen_ai.operation.name': 'agent_message',
        ...(e.to ? { 'monomind.message.to': e.to } : {}),
        ...(capture && e.subject ? { 'monomind.message.subject': clip(e.subject) } : {}),
        ...(capture && e.msg ? { 'gen_ai.input.messages': clip(e.msg) } : {}),
      }),
      status: { code: 1 },
    });
  };

  const handleLifecycle = (e: BusEvent): void => {
    const child = createChildContext(getRoleCtx(e.from));
    exporter.record({
      traceId: child.traceId,
      spanId: child.spanId,
      ...(child.parentSpanId ? { parentSpanId: child.parentSpanId } : {}),
      name: `org.${e.type}`,
      kind: 1,
      startTimeUnixNano: msToUnixNano(e.ts),
      endTimeUnixNano: msToUnixNano(e.ts),
      attributes: toOtlpAttributes({
        ...baseAttrs(e),
        'monomind.event.type': e.type,
        ...(e.reason ? { 'monomind.event.reason': e.reason } : {}),
        ...(capture && e.msg ? { 'monomind.event.message': clip(e.msg) } : {}),
      }),
      status: { code: 1 },
    });
    if (e.type === 'status' && e.msg === 'org stopped') {
      void exporter.flush();
    }
  };

  const unsubscribe = bus.subscribe((e: BusEvent) => {
    switch (e.type) {
      case 'usage':
        handleUsage(e);
        break;
      case 'tool':
        handleTool(e);
        break;
      case 'tool_result':
        handleToolResult(e);
        break;
      case 'message':
      case 'xorg':
        handleMessage(e);
        break;
      case 'status':
      case 'gate':
      case 'question':
      case 'audit':
        handleLifecycle(e);
        break;
      default:
        break;
    }
  });

  return {
    traceContext: rootCtx,
    // The role's last exported span: a fresh span id here would parent to nothing.
    getRoleTraceparent: (role: string): string => formatTraceparent(getRoleCtx(role)),
    setRoleModel(role: string, model: string | undefined): void {
      if (model) roleModels[role] = model;
    },
    recordEnvelopeTraceparent(role: string, body: string): void {
      const parsed = extractTraceparentFromEnvelope(body);
      // Within one trace the 'message' event already set a closer parent.
      if (parsed && parsed.traceId !== getRoleCtx(role).traceId) roleTraces.set(role, parsed);
    },
    flush: () => exporter.flush(),
    async settle(timeoutMs = 3_000): Promise<void> {
      // Calls that never reported a result would otherwise vanish.
      for (const [callId, p] of pendingTools) {
        exporter.record({
          traceId: p.traceId,
          spanId: p.spanId,
          ...(p.parentSpanId ? { parentSpanId: p.parentSpanId } : {}),
          name: `execute_tool ${p.tool}`,
          kind: 1,
          startTimeUnixNano: msToUnixNano(p.startMs),
          endTimeUnixNano: msToUnixNano(p.startMs),
          attributes: toOtlpAttributes({
            'monomind.org': bus.org,
            'monomind.run': bus.run,
            'gen_ai.agent.name': p.from,
            'gen_ai.operation.name': 'execute_tool',
            'gen_ai.tool.name': p.tool,
            'gen_ai.tool.call.id': callId,
          }),
        });
      }
      pendingTools.clear();
      recordRoot();
      const work = ownsExporter ? exporter.shutdown() : exporter.flush();
      await Promise.race([
        work,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          (t as { unref?: () => void }).unref?.();
        }),
      ]);
    },
    unsubscribe,
  };
}
