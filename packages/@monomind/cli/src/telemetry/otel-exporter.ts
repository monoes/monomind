// packages/@monomind/cli/src/telemetry/otel-exporter.ts
// Lightweight, zero-dependency OTLP/HTTP JSON span exporter.
// Strictly opt-in via MONOMIND_OTLP_ENDPOINT; zero overhead when unset.

export type OtelAttributeValue =
  { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };

export interface OtelKeyValue {
  key: string;
  value: OtelAttributeValue;
}

export interface OtelSpanEvent {
  timeUnixNano: string;
  name: string;
  attributes?: OtelKeyValue[];
}

export interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  /** 1=INTERNAL, 2=SERVER, 3=CLIENT, 4=PRODUCER, 5=CONSUMER */
  kind: 1 | 2 | 3 | 4 | 5;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtelKeyValue[];
  /** 0=UNSET, 1=OK, 2=ERROR */
  status?: { code: 0 | 1 | 2; message?: string };
  events?: OtelSpanEvent[];
}

export interface OtlpExporterOptions {
  endpoint?: string | null;
  headers?: string | Record<string, string>;
  serviceName?: string;
  serviceVersion?: string;
  maxBatchSize?: number;
  maxQueueSize?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
}

/** Return the configured OTLP HTTP endpoint, or null when tracing is disabled. */
export function getOtlpEndpoint(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.MONOMIND_OTLP_ENDPOINT?.trim();
  return raw ? raw : null;
}

/** Fast-path check: true only when MONOMIND_OTLP_ENDPOINT is configured. */
export function isOtelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return getOtlpEndpoint(env) !== null;
}

/** Privacy gate: prompt/file bodies are NEVER captured unless explicitly opted in. */
export function shouldCaptureContent(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MONOMIND_OTEL_CAPTURE_CONTENT === '1';
}

/** Convert epoch milliseconds to an OTLP nanosecond decimal string. */
export function msToUnixNano(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : Date.now();
  return String(BigInt(safeMs) * 1_000_000n);
}

/** Convert a plain record into OTLP KeyValue attributes, skipping null/undefined. */
export function toOtlpAttributes(
  attrs: Record<string, string | number | boolean | undefined | null>,
): OtelKeyValue[] {
  const out: OtelKeyValue[] = [];
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'string') {
      out.push({ key, value: { stringValue: val } });
    } else if (typeof val === 'boolean') {
      out.push({ key, value: { boolValue: val } });
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      if (Number.isInteger(val)) {
        out.push({ key, value: { intValue: String(val) } });
      } else {
        out.push({ key, value: { doubleValue: val } });
      }
    }
  }
  return out;
}

/** Resolve the full OTLP/HTTP traces URL, appending `/v1/traces` when not present. */
export function resolveOtlpTracesUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/v1/traces')) return trimmed;
  return `${trimmed}/v1/traces`;
}

/** Parse comma-separated `k=v,k2=v2` OTLP header string (standard OTel format). */
function parseHeaders(input: string | Record<string, string> | undefined): Record<string, string> {
  if (!input) return {};
  if (typeof input !== 'string') return { ...input };
  const out: Record<string, string> = {};
  for (const pair of input.split(',')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

/** Build an OTLP v1 `ExportTraceServiceRequest` JSON payload. */
export function buildOtlpPayload(
  spans: OtelSpan[],
  serviceName = 'monomind',
  serviceVersion?: string,
) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: toOtlpAttributes({
            'service.name': serviceName,
            ...(serviceVersion ? { 'service.version': serviceVersion } : {}),
          }),
        },
        scopeSpans: [
          {
            scope: {
              name: 'monomind.otel',
              ...(serviceVersion ? { version: serviceVersion } : {}),
            },
            spans,
          },
        ],
      },
    ],
  };
}

/**
 * Bounded, fire-and-forget OTLP/HTTP JSON span exporter.
 * Never throws into caller paths; flush() awaits in-flight exports.
 */
export class OtlpSpanExporter {
  private readonly url: string | null;
  private readonly headers: Record<string, string>;
  private readonly serviceName: string;
  private readonly serviceVersion?: string;
  private readonly maxBatchSize: number;
  private readonly maxQueueSize: number;
  private readonly timeoutMs: number;
  private queue: OtelSpan[] = [];
  private inflight: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: OtlpExporterOptions = {}) {
    const endpoint = opts.endpoint !== undefined ? opts.endpoint : getOtlpEndpoint();
    this.url = endpoint ? resolveOtlpTracesUrl(endpoint) : null;
    this.headers = parseHeaders(opts.headers ?? process.env.MONOMIND_OTLP_HEADERS);
    this.serviceName = opts.serviceName ?? process.env.OTEL_SERVICE_NAME ?? 'monomind';
    this.serviceVersion = opts.serviceVersion;
    this.maxBatchSize = opts.maxBatchSize ?? 64;
    this.maxQueueSize = opts.maxQueueSize ?? 1024;
    this.timeoutMs = opts.timeoutMs ?? 5_000;

    const intervalMs = opts.flushIntervalMs ?? 1_000;
    if (this.url && intervalMs > 0) {
      this.timer = setInterval(() => {
        if (this.queue.length > 0) void this.flush();
      }, intervalMs);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  get enabled(): boolean {
    return this.url !== null;
  }

  record(span: OtelSpan): void {
    if (!this.url) return;
    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
    }
    this.queue.push(span);
    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  flush(): Promise<void> {
    if (!this.url) return Promise.resolve();
    if (this.queue.length === 0) return this.inflight;
    const batch = this.queue.splice(0, this.queue.length);
    this.inflight = this.inflight
      .then(() => this.sendBatch(batch))
      .catch(() => {
        /* never break callers */
      });
    return this.inflight;
  }

  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  private async sendBatch(spans: OtelSpan[]): Promise<void> {
    if (!this.url || spans.length === 0) return;
    const payload = buildOtlpPayload(spans, this.serviceName, this.serviceVersion);
    try {
      await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...this.headers,
        },
        body: JSON.stringify(payload),
        // Custom auth headers would follow a redirect to another origin.
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (process.env.DEBUG || process.env.MONOMIND_DEBUG) {
        console.error(
          '[monomind-otel] export failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }
}

let sharedExporter: OtlpSpanExporter | null = null;
let sharedEndpoint: string | null = null;

/** Lazily obtain a process-shared exporter for the current MONOMIND_OTLP_ENDPOINT. */
export function getSharedOtelExporter(
  env: NodeJS.ProcessEnv = process.env,
): OtlpSpanExporter | null {
  const endpoint = getOtlpEndpoint(env);
  if (!endpoint) return null;
  if (sharedExporter && sharedEndpoint === endpoint) return sharedExporter;
  sharedEndpoint = endpoint;
  sharedExporter = new OtlpSpanExporter({
    endpoint,
    headers: env.MONOMIND_OTLP_HEADERS,
  });
  return sharedExporter;
}

/** Flush the process-shared exporter (used by short-lived CLI commands and tests). */
export async function flushSharedOtelExporter(): Promise<void> {
  if (!sharedExporter) return;
  await sharedExporter.flush();
}

/** Reset the cached process-shared exporter (for tests). */
export function resetSharedOtelExporter(): void {
  if (sharedExporter) {
    void sharedExporter.shutdown();
    sharedExporter = null;
  }
  sharedEndpoint = null;
}
