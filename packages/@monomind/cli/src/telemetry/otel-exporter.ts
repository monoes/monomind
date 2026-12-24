// packages/@monomind/cli/src/telemetry/otel-exporter.ts
// Lightweight, zero-dependency OTLP/HTTP JSON span exporter.
// Strictly opt-in via MONOMIND_OTLP_ENDPOINT; zero overhead when unset.

import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';
import { isLocalhostUrl, isOffline } from '../utils/offline.mjs';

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
  /** Override environment variables (proxy, debug). Defaults to live `process.env`. */
  env?: NodeJS.ProcessEnv;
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

/** Resolve the proxy URL for `target`, honouring HTTP_PROXY, HTTPS_PROXY and NO_PROXY. */
export function resolveProxyUrl(target: URL, env: NodeJS.ProcessEnv = process.env): string | null {
  const noProxy = env.NO_PROXY?.trim() || env.no_proxy?.trim() || '';
  if (noProxy) {
    const targetHost = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const targetPort = target.port || (target.protocol === 'https:' ? '443' : '80');
    for (const entry of noProxy.split(',')) {
      const raw = entry.trim().toLowerCase();
      if (!raw) continue;
      if (raw === '*') return null;
      let host = raw;
      let port: string | undefined;
      if (raw.startsWith('[')) {
        const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
        if (!m) continue;
        host = m[1];
        port = m[2];
      } else {
        const idx = raw.indexOf(':');
        if (idx > 0 && idx === raw.lastIndexOf(':')) {
          host = raw.slice(0, idx);
          port = raw.slice(idx + 1);
        }
      }
      if (port && port !== targetPort) continue;
      const suffix = host.replace(/^\*?\./, '');
      if (!suffix) continue;
      if (targetHost === suffix || targetHost.endsWith(`.${suffix}`)) return null;
    }
  }
  const raw =
    target.protocol === 'https:'
      ? env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || ''
      : target.protocol === 'http:'
        ? env.HTTP_PROXY?.trim() || env.http_proxy?.trim() || ''
        : '';
  if (!raw) return null;
  // `host:port` without a scheme means an HTTP proxy, as in curl.
  return raw.includes('://') ? raw : `http://${raw}`;
}

function proxyAuthHeader(proxy: URL): Record<string, string> {
  if (!proxy.username && !proxy.password) return {};
  const token = Buffer.from(
    `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
  ).toString('base64');
  return { 'proxy-authorization': `Basic ${token}` };
}

function readBoundedResponse(res: http.IncomingMessage, maxBytes = 256): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let len = 0;
    res.on('data', (c: Buffer) => {
      if (len < maxBytes) {
        const slice = len + c.length > maxBytes ? c.subarray(0, maxBytes - len) : c;
        chunks.push(slice);
        len += slice.length;
      }
    });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
    res.on('error', () => resolve(''));
  });
}

function defaultPort(u: URL): number {
  return u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
}

/** POST JSON to `target` without following redirects, honouring an optional HTTP/HTTPS proxy. */
async function postOtlpJson(
  target: URL,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  proxyRaw: string | null,
): Promise<{ status: number; body: string }> {
  const payload = Buffer.from(body, 'utf8');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  let tunnel: import('node:net').Socket | undefined;

  const runDirect = (
    reqMod: typeof http | typeof https,
    opts: http.RequestOptions | https.RequestOptions,
  ): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const req = reqMod.request({ ...opts, signal: ac.signal }, (res) => {
        void readBoundedResponse(res).then((text) =>
          resolve({ status: res.statusCode ?? 0, body: text }),
        );
      });
      req.on('error', reject);
      req.end(payload);
    });

  try {
    const baseHeaders: Record<string, string> = {
      'content-type': 'application/json',
      'content-length': String(payload.byteLength),
      ...headers,
    };

    if (!proxyRaw) {
      const mod = target.protocol === 'https:' ? https : http;
      return await runDirect(mod, {
        method: 'POST',
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: defaultPort(target),
        path: `${target.pathname}${target.search}`,
        headers: baseHeaders,
      });
    }

    const proxy = new URL(proxyRaw);
    const proxyMod = proxy.protocol === 'https:' ? https : http;
    const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
    const proxyPort = defaultPort(proxy);
    const auth = proxyAuthHeader(proxy);

    if (target.protocol === 'http:') {
      return await runDirect(proxyMod, {
        method: 'POST',
        hostname: proxyHost,
        port: proxyPort,
        path: target.toString(),
        headers: { host: target.host, ...auth, ...baseHeaders },
      });
    }

    // HTTPS target over HTTP/HTTPS proxy: establish CONNECT tunnel, then TLS + POST.
    const targetHost = target.hostname.replace(/^\[|\]$/g, '');
    const authority = `${target.hostname}:${defaultPort(target)}`;
    const tunnelSocket = await new Promise<import('node:net').Socket>((resolve, reject) => {
      const conn = proxyMod.request({
        method: 'CONNECT',
        hostname: proxyHost,
        port: proxyPort,
        path: authority,
        headers: { host: authority, ...auth },
        signal: ac.signal,
      });
      conn.on('connect', (res, socket) => {
        if (res.statusCode === 200) {
          resolve(socket);
        } else {
          socket.destroy();
          reject(new Error(`proxy CONNECT failed: HTTP ${res.statusCode ?? 0}`));
        }
      });
      conn.on('error', reject);
      conn.end();
    });
    tunnel = tunnelSocket;

    return await runDirect(https, {
      method: 'POST',
      hostname: targetHost,
      port: defaultPort(target),
      path: `${target.pathname}${target.search}`,
      headers: baseHeaders,
      // No `agent` here: any agent, `agent: false` included, ignores createConnection
      // and dials the target directly.
      createConnection: () =>
        tls.connect({
          socket: tunnelSocket,
          host: targetHost,
          servername: isIP(targetHost) ? '' : targetHost,
        }),
    });
  } finally {
    clearTimeout(timer);
    tunnel?.destroy();
  }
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
  private readonly envOverride?: NodeJS.ProcessEnv;
  private queue: OtelSpan[] = [];
  private inflight: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: OtlpExporterOptions = {}) {
    this.envOverride = opts.env;
    const env = opts.env ?? process.env;
    const endpoint = opts.endpoint !== undefined ? opts.endpoint : getOtlpEndpoint(env);
    this.url = endpoint ? resolveOtlpTracesUrl(endpoint) : null;
    this.headers = parseHeaders(opts.headers ?? env.MONOMIND_OTLP_HEADERS);
    this.serviceName = opts.serviceName ?? env.OTEL_SERVICE_NAME ?? 'monomind';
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
    const env = this.envOverride ?? process.env;
    if (isOffline({ env }) && !isLocalhostUrl(this.url)) return;
    const payload = buildOtlpPayload(spans, this.serviceName, this.serviceVersion);
    try {
      const target = new URL(this.url);
      const proxyUrl = resolveProxyUrl(target, env);
      const res = await postOtlpJson(
        target,
        this.headers,
        JSON.stringify(payload),
        this.timeoutMs,
        proxyUrl,
      );
      if ((res.status < 200 || res.status >= 300) && (env.DEBUG || env.MONOMIND_DEBUG)) {
        console.error(
          `[monomind-otel] export failed: HTTP ${res.status}${res.body ? ` ${res.body}` : ''}`,
        );
      }
    } catch (err) {
      if (env.DEBUG || env.MONOMIND_DEBUG) {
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
  if (isOffline({ env }) && !isLocalhostUrl(endpoint)) return null;
  if (sharedExporter && sharedEndpoint === endpoint) return sharedExporter;
  sharedEndpoint = endpoint;
  sharedExporter = new OtlpSpanExporter({
    endpoint,
    headers: env.MONOMIND_OTLP_HEADERS,
    env: env === process.env ? undefined : env,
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
