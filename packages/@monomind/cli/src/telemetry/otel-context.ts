// packages/@monomind/cli/src/telemetry/otel-context.ts
// W3C Trace Context (traceparent) helpers for distributed tracing across
// OrgBus, org_send envelopes, MCP _meta, hooks, and agent exec child env.

import { randomBytes } from 'node:crypto';

export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags: string;
}

export interface ChildTraceContext extends TraceContext {
  parentSpanId?: string;
}

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000';
const ALL_ZERO_SPAN_ID = '0000000000000000';

/** Matches an envelope `[traceparent 00-<trace>-<span>-<flags>]` line. */
const ENVELOPE_TRACEPARENT_RE =
  /^\[traceparent (00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2})\][^\S\n]*(?:\n|$)/m;
const ENVELOPE_TRACEPARENT_ALL_RE =
  /^\[traceparent 00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}\][^\S\n]*(?:\n|$)/gm;
/** Existing `#327` chain trace line — preserved when stamping traceparent. */
const CHAIN_TRACE_LINE_RE = /^(\[trace chn_[A-Za-z0-9_-]+ hop=\d+\][^\S\n]*\n?)/;

/** Generate a 16-byte (32 hex char) non-zero W3C trace ID. */
export function generateTraceId(): string {
  for (let i = 0; i < 4; i++) {
    const id = randomBytes(16).toString('hex');
    if (id !== ALL_ZERO_TRACE_ID) return id;
  }
  return '00000000000000000000000000000001';
}

/** Generate an 8-byte (16 hex char) non-zero W3C span ID. */
export function generateSpanId(): string {
  for (let i = 0; i < 4; i++) {
    const id = randomBytes(8).toString('hex');
    if (id !== ALL_ZERO_SPAN_ID) return id;
  }
  return '0000000000000001';
}

/** Parse a W3C traceparent string. Returns null when missing or invalid. */
export function parseTraceparent(value: string | undefined | null): TraceContext | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) return null;
  const [, traceId, spanId, traceFlags] = match;
  if (traceId === ALL_ZERO_TRACE_ID || spanId === ALL_ZERO_SPAN_ID) return null;
  return { traceId, spanId, traceFlags };
}

/** Format a TraceContext as a W3C traceparent string. */
export function formatTraceparent(ctx: TraceContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags || '01'}`;
}

/** Create a child span context inheriting traceId and parentSpanId when parent is provided. */
export function createChildContext(parent?: TraceContext | null): ChildTraceContext {
  if (parent) {
    return {
      traceId: parent.traceId,
      spanId: generateSpanId(),
      parentSpanId: parent.spanId,
      traceFlags: parent.traceFlags || '01',
    };
  }
  return {
    traceId: generateTraceId(),
    spanId: generateSpanId(),
    traceFlags: '01',
  };
}

/** Read W3C traceparent from environment (`TRACEPARENT` or `traceparent`). */
export function readTraceparentFromEnv(env: NodeJS.ProcessEnv = process.env): TraceContext | null {
  return parseTraceparent(env.TRACEPARENT ?? env.traceparent);
}

/** Return a shallow copy of env with TRACEPARENT injected when ctx is non-null. */
export function injectTraceparentEnv(
  env: Record<string, string | undefined> | NodeJS.ProcessEnv | undefined,
  ctx: TraceContext | null | undefined,
): Record<string, string | undefined> {
  if (!ctx) return env ? { ...env } : {};
  return {
    ...(env ?? {}),
    TRACEPARENT: formatTraceparent(ctx),
  };
}

/** Extract W3C traceparent from an org_send envelope body. */
export function extractTraceparentFromEnvelope(body: string | undefined): TraceContext | null {
  if (typeof body !== 'string' || !body.includes('[traceparent ')) return null;
  const match = ENVELOPE_TRACEPARENT_RE.exec(body);
  return match ? parseTraceparent(match[1]) : null;
}

/** Stamp `[traceparent ...]` into an org_send envelope body, preserving any `[trace chn_...]` line. */
export function injectTraceparentIntoEnvelope(body: string, ctx: TraceContext): string {
  const line = `[traceparent ${formatTraceparent(ctx)}]`;
  const cleaned = body.replace(ENVELOPE_TRACEPARENT_ALL_RE, '');
  const chainMatch = CHAIN_TRACE_LINE_RE.exec(cleaned);
  if (chainMatch) {
    const chainHeader = chainMatch[1].endsWith('\n') ? chainMatch[1] : `${chainMatch[1]}\n`;
    const rest = cleaned.slice(chainMatch[1].length).replace(/^\n+/, '');
    return rest ? `${chainHeader}${line}\n${rest}` : `${chainHeader}${line}`;
  }
  const rest = cleaned.replace(/^\n+/, '');
  return rest ? `${line}\n${rest}` : line;
}

/** Extract W3C traceparent from MCP `tools/call` params (`_meta.traceparent`). */
export function extractTraceparentFromMcpMeta(
  params: Record<string, unknown> | undefined,
): TraceContext | null {
  if (!params || typeof params !== 'object') return null;
  const meta = params._meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const raw = (meta as Record<string, unknown>).traceparent;
  return typeof raw === 'string' ? parseTraceparent(raw) : null;
}
