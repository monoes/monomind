// packages/@monomind/cli/src/orgrt/otel-propagate.ts
// W3C traceparent propagation helpers for org_send envelopes and agent exec child env.

import {
  createChildContext,
  extractTraceparentFromEnvelope,
  formatTraceparent,
  injectTraceparentEnv,
  injectTraceparentIntoEnvelope,
  parseTraceparent,
  readTraceparentFromEnv,
} from '../telemetry/otel-context.js';
import { isOtelEnabled } from '../telemetry/otel-exporter.js';

/**
 * Stamp a W3C traceparent onto an outbound org_send envelope body.
 * No-op when `traceparent` is undefined or invalid (zero overhead when tracing is off).
 */
export function stampEnvelopeTraceparent(body: string, traceparent: string | undefined): string {
  if (!traceparent) return body;
  const parsed = parseTraceparent(traceparent);
  if (!parsed) return body;
  return injectTraceparentIntoEnvelope(body, parsed);
}

/** Extract a W3C traceparent string from an inbound org_send envelope body, if present. */
export function readEnvelopeTraceparent(body: string | undefined): string | undefined {
  const parsed = extractTraceparentFromEnvelope(body);
  return parsed ? formatTraceparent(parsed) : undefined;
}

/**
 * Build a child process environment with W3C TRACEPARENT propagated for `agent exec`.
 * - If neither `TRACEPARENT` nor `MONOMIND_OTLP_ENDPOINT` is active, returns `env` unchanged.
 * - If an active parent `TRACEPARENT` exists (in `env` or `parentEnv`), creates a child span
 *   context in the same traceId so the child process renders under the parent trace.
 * - If `MONOMIND_OTLP_ENDPOINT` is set without a parent `TRACEPARENT`, mints a fresh traceparent.
 */
export function childEnvWithTraceparent(
  env: Record<string, string | undefined> | NodeJS.ProcessEnv | undefined,
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const existing = readTraceparentFromEnv(env) ?? readTraceparentFromEnv(parentEnv);
  const otelActive = isOtelEnabled(env) || isOtelEnabled(parentEnv);
  if (!existing && !otelActive) {
    return env ? { ...env } : {};
  }
  const child = createChildContext(existing);
  return injectTraceparentEnv(env, child);
}
