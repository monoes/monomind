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
 * With MONOMIND_OTLP_ENDPOINT unset, returns `env` unchanged. Otherwise forwards the
 * parent TRACEPARENT (agent exec records no span of its own), or mints one so the
 * child's spans share a trace.
 */
export function childEnvWithTraceparent(
  env: Record<string, string | undefined> | NodeJS.ProcessEnv | undefined,
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  if (!isOtelEnabled(env) && !isOtelEnabled(parentEnv)) return env ? { ...env } : {};
  const existing = readTraceparentFromEnv(env) ?? readTraceparentFromEnv(parentEnv);
  return injectTraceparentEnv(env, existing ?? createChildContext());
}
