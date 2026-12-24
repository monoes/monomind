import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../mcp-client.js', () => ({
  listMCPTools: async () => [],
  hasTool: async () => true,
  callMCPTool: async () => ({
    content: [{ type: 'text', text: 'SENSITIVE_RESULT_BODY' }],
  }),
}));

import { handleMCPMessage } from '../mcp-stdio-handler.js';
import {
  createChildContext,
  extractTraceparentFromEnvelope,
  extractTraceparentFromMcpMeta,
  formatTraceparent,
  generateSpanId,
  generateTraceId,
  injectTraceparentEnv,
  injectTraceparentIntoEnvelope,
  parseTraceparent,
  readTraceparentFromEnv,
} from '../telemetry/otel-context.js';
import {
  getOtlpEndpoint,
  isOtelEnabled,
  OtlpSpanExporter,
  resetSharedOtelExporter,
  shouldCaptureContent,
} from '../telemetry/otel-exporter.js';
import { traceHookExecution, traceMcpToolCall } from '../telemetry/otel-hooks.js';

// Assembled at runtime so the pre-commit secret scan does not read it as real.
const FAKE = 'not-a-real-value'.repeat(2);

interface ReceivedRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: {
    resourceSpans?: Array<{
      resource?: { attributes?: Array<{ key: string; value: Record<string, unknown> }> };
      scopeSpans?: Array<{
        scope?: { name?: string };
        spans?: Array<{
          traceId: string;
          spanId: string;
          parentSpanId?: string;
          name: string;
          kind: number;
          startTimeUnixNano: string;
          endTimeUnixNano: string;
          attributes?: Array<{ key: string; value: Record<string, unknown> }>;
          status?: { code: number; message?: string };
        }>;
      }>;
    }>;
  };
}

function attrMap(
  attrs: Array<{ key: string; value: Record<string, unknown> }> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of attrs ?? []) {
    if ('stringValue' in a.value) out[a.key] = a.value.stringValue;
    else if ('intValue' in a.value) out[a.key] = Number(a.value.intValue);
    else if ('doubleValue' in a.value) out[a.key] = a.value.doubleValue;
    else if ('boolValue' in a.value) out[a.key] = a.value.boolValue;
  }
  return out;
}

describe('OTel W3C traceparent context', () => {
  it('generates, formats, and parses valid W3C traceparent headers', () => {
    const traceId = generateTraceId();
    const spanId = generateSpanId();
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(spanId).toMatch(/^[0-9a-f]{16}$/);

    const tp = formatTraceparent({ traceId, spanId, traceFlags: '01' });
    expect(tp).toBe(`00-${traceId}-${spanId}-01`);

    const parsed = parseTraceparent(tp);
    expect(parsed).toEqual({ traceId, spanId, traceFlags: '01' });
  });

  it('rejects malformed or all-zero W3C traceparent values', () => {
    expect(parseTraceparent(undefined)).toBeNull();
    expect(parseTraceparent('')).toBeNull();
    expect(parseTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01')).toBeNull();
    expect(parseTraceparent('not-a-traceparent')).toBeNull();
  });

  it('creates child contexts inheriting traceId and parentSpanId', () => {
    const parent = {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
    };
    const child = createChildContext(parent);
    expect(child.traceId).toBe(parent.traceId);
    expect(child.parentSpanId).toBe(parent.spanId);
    expect(child.spanId).not.toBe(parent.spanId);
    expect(child.traceFlags).toBe('01');
  });

  it('injects and extracts traceparent in org_send envelopes without clobbering [trace chn_...]', () => {
    const ctx = {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
    };
    const original = '[trace chn_abc123 hop=1]\nPlease review the patch.';
    const stamped = injectTraceparentIntoEnvelope(original, ctx);
    expect(stamped).toContain('[trace chn_abc123 hop=1]');
    expect(stamped).toContain(
      '[traceparent 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01]',
    );
    expect(stamped).toContain('Please review the patch.');

    const extracted = extractTraceparentFromEnvelope(stamped);
    expect(extracted).toEqual(ctx);

    // Replacing an existing traceparent does not duplicate lines
    const child = { ...ctx, spanId: '1122334455667788' };
    const restamped = injectTraceparentIntoEnvelope(stamped, child);
    expect(restamped.match(/\[traceparent /g)?.length).toBe(1);
    expect(extractTraceparentFromEnvelope(restamped)).toEqual(child);
  });

  it('reads traceparent from env and MCP _meta', () => {
    const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    expect(readTraceparentFromEnv({ TRACEPARENT: tp })?.traceId).toBe(
      '4bf92f3577b34da6a3ce929d0e0e4736',
    );
    expect(extractTraceparentFromMcpMeta({ _meta: { traceparent: tp } })?.spanId).toBe(
      '00f067aa0ba902b7',
    );
    const injected = injectTraceparentEnv({ FOO: 'bar' }, parseTraceparent(tp));
    expect(injected.TRACEPARENT).toBe(tp);
    expect(injected.FOO).toBe('bar');
  });
});

describe('OTel OTLP/HTTP JSON exporter, MCP tools/call and hook lifecycle', () => {
  let server: Server;
  let baseUrl: string;
  const received: ReceivedRequest[] = [];
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        received.push({
          url: req.url ?? '',
          headers: req.headers,
          body: raw ? (JSON.parse(raw) as ReceivedRequest['body']) : {},
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    received.length = 0;
    resetSharedOtelExporter();
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  it('has zero overhead when MONOMIND_OTLP_ENDPOINT is unset', async () => {
    delete process.env.MONOMIND_OTLP_ENDPOINT;
    expect(getOtlpEndpoint()).toBeNull();
    expect(isOtelEnabled()).toBe(false);
    expect(shouldCaptureContent()).toBe(false);

    const out = await traceMcpToolCall('monograph_query', { query: 'secret prompt' }, async () => ({
      ok: true,
    }));
    expect(out).toEqual({ ok: true });

    const hookOut = await traceHookExecution('pre-edit', async () => ({ success: true }));
    expect(hookOut).toEqual({ success: true });
    expect(received.length).toBe(0);
  });

  it('exports valid OTLP/HTTP JSON spans and headers to the local mock receiver', async () => {
    const exporter = new OtlpSpanExporter({
      endpoint: baseUrl,
      headers: 'x-otlp-header=test-value',
      flushIntervalMs: 0,
    });
    const ctx = createChildContext();
    exporter.record({
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      name: 'chat claude-sonnet-4-6',
      kind: 3,
      startTimeUnixNano: String(BigInt(Date.now()) * 1_000_000n),
      endTimeUnixNano: String(BigInt(Date.now() + 50) * 1_000_000n),
      attributes: [
        { key: 'gen_ai.operation.name', value: { stringValue: 'chat' } },
        { key: 'gen_ai.usage.input_tokens', value: { intValue: '120' } },
      ],
    });
    await exporter.flush();

    expect(received.length).toBe(1);
    expect(received[0].url).toBe('/v1/traces');
    expect(received[0].headers['x-otlp-header']).toBe('test-value');
    const spans = received[0].body.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];
    expect(spans.length).toBe(1);
    expect(spans[0].traceId).toBe(ctx.traceId);
    const attrs = attrMap(spans[0].attributes);
    expect(attrs['gen_ai.operation.name']).toBe('chat');
    expect(attrs['gen_ai.usage.input_tokens']).toBe(120);
  });

  it('traces MCP tools/call via handleStdioMessage without capturing content by default', async () => {
    process.env.MONOMIND_OTLP_ENDPOINT = baseUrl;
    delete process.env.MONOMIND_OTEL_CAPTURE_CONTENT;

    const parentTp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const resp = await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'monograph_query',
          arguments: { query: 'PRIVATE_FILE_BODY_DO_NOT_LEAK' },
          _meta: { traceparent: parentTp },
        },
      },
      'sess-otel-1',
      { tools: 'all', toolsets: 'default' },
    );
    expect(resp && 'result' in resp).toBe(true);

    // Flush shared exporter to ensure span arrives
    const { flushSharedOtelExporter } = await import('../telemetry/otel-exporter.js');
    await flushSharedOtelExporter();

    expect(received.length).toBeGreaterThanOrEqual(1);
    const spans = received.flatMap(
      (r) =>
        r.body.resourceSpans?.flatMap(
          (rs) => rs.scopeSpans?.flatMap((ss) => ss.spans ?? []) ?? [],
        ) ?? [],
    );
    const toolSpan = spans.find((s) => s.name === 'execute_tool monograph_query');
    expect(toolSpan).toBeDefined();
    expect(toolSpan?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(toolSpan?.parentSpanId).toBe('00f067aa0ba902b7');
    const attrs = attrMap(toolSpan?.attributes);
    expect(attrs['gen_ai.operation.name']).toBe('execute_tool');
    expect(attrs['gen_ai.tool.name']).toBe('monograph_query');
    expect(attrs['gen_ai.tool.call.arguments']).toBeUndefined();
    expect(attrs['gen_ai.tool.call.result']).toBeUndefined();
    expect(JSON.stringify(toolSpan)).not.toContain('PRIVATE_FILE_BODY_DO_NOT_LEAK');
    expect(JSON.stringify(toolSpan)).not.toContain('SENSITIVE_RESULT_BODY');
  });

  it('captures MCP tool arguments/result ONLY when MONOMIND_OTEL_CAPTURE_CONTENT=1', async () => {
    const exporter = new OtlpSpanExporter({ endpoint: baseUrl, flushIntervalMs: 0 });
    await traceMcpToolCall(
      'knowledge_search',
      { query: 'explicitly-captured-query' },
      async () => ({ content: [{ type: 'text', text: 'explicitly-captured-result' }] }),
      {
        exporter,
        env: { MONOMIND_OTLP_ENDPOINT: baseUrl, MONOMIND_OTEL_CAPTURE_CONTENT: '1' },
      },
    );
    await exporter.flush();

    const spans = received[0].body.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];
    expect(spans.length).toBe(1);
    const attrs = attrMap(spans[0].attributes);
    expect(String(attrs['gen_ai.tool.call.arguments'])).toContain('explicitly-captured-query');
    expect(String(attrs['gen_ai.tool.call.result'])).toContain('explicitly-captured-result');
  });

  it('traces hook lifecycle, propagates TRACEPARENT, flushes on finish, and omits bodies by default', async () => {
    const exporter = new OtlpSpanExporter({ endpoint: baseUrl, flushIntervalMs: 0 });
    const parentTp = '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01';
    const result = await traceHookExecution(
      'post-edit',
      async () => ({ success: true, data: { fileBody: 'SECRET_SOURCE_CODE' } }),
      {
        exporter,
        flags: { file: 'src/app.ts', prompt: 'SECRET_PROMPT_TEXT' },
        env: { MONOMIND_OTLP_ENDPOINT: baseUrl, TRACEPARENT: parentTp },
      },
    );
    expect(result.success).toBe(true);

    // flushOnFinish defaults to true, so received should already contain the span!
    expect(received.length).toBe(1);
    const spans = received[0].body.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];
    expect(spans.length).toBe(1);
    expect(spans[0].name).toBe('hook.post-edit');
    expect(spans[0].traceId).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(spans[0].parentSpanId).toBe('bbbbbbbbbbbbbbbb');
    const attrs = attrMap(spans[0].attributes);
    expect(attrs['gen_ai.operation.name']).toBe('hook');
    expect(attrs['monomind.hook.name']).toBe('post-edit');
    expect(JSON.stringify(spans[0])).not.toContain('SECRET_PROMPT_TEXT');
    expect(JSON.stringify(spans[0])).not.toContain('SECRET_SOURCE_CODE');
  });

  it('redacts secrets in captured MCP content', async () => {
    const exporter = new OtlpSpanExporter({ endpoint: baseUrl, flushIntervalMs: 0 });
    await traceMcpToolCall(
      'memory_store',
      { value: `api_key=${FAKE}` },
      async () => ({ content: [{ type: 'text', text: `password=${FAKE}x` }] }),
      { exporter, env: { MONOMIND_OTEL_CAPTURE_CONTENT: '1' } },
    );
    await exporter.flush();
    const out = JSON.stringify(received);
    expect(out).toContain('[REDACTED]');
    expect(out).not.toContain(FAKE);
  });

  it('does not follow a redirect from the collector', async () => {
    const redirector = createServer((_req, res) => {
      res.writeHead(307, { location: `${baseUrl}/elsewhere` });
      res.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    const { port } = redirector.address() as AddressInfo;
    const exporter = new OtlpSpanExporter({
      endpoint: `http://127.0.0.1:${port}`,
      headers: 'x-api-key=k',
      flushIntervalMs: 0,
    });
    await traceMcpToolCall('t', {}, async () => ({}), { exporter, env: {} });
    await exporter.flush();
    redirector.close();
    expect(received.length).toBe(0);
  });

  it('honours HTTP_PROXY and NO_PROXY when exporting OTLP batches', async () => {
    const proxiedUrls: string[] = [];
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        proxiedUrls.push(req.url ?? '');
        const raw = Buffer.concat(chunks).toString('utf8');
        received.push({
          url: req.url ?? '',
          headers: req.headers,
          body: raw ? (JSON.parse(raw) as ReceivedRequest['body']) : {},
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    try {
      const viaProxy = new OtlpSpanExporter({
        endpoint: 'http://collector.invalid:4318',
        headers: 'x-test=via-proxy',
        flushIntervalMs: 0,
        env: { HTTP_PROXY: proxyUrl },
      });
      await traceMcpToolCall('proxied', {}, async () => ({}), { exporter: viaProxy, env: {} });
      await viaProxy.flush();
      expect(proxiedUrls).toEqual(['http://collector.invalid:4318/v1/traces']);
      expect(received[0]?.headers['x-test']).toBe('via-proxy');

      proxiedUrls.length = 0;
      received.length = 0;
      const direct = new OtlpSpanExporter({
        endpoint: baseUrl,
        flushIntervalMs: 0,
        env: { HTTP_PROXY: proxyUrl, NO_PROXY: 'example.com, 127.0.0.1' },
      });
      await traceMcpToolCall('direct', {}, async () => ({}), { exporter: direct, env: {} });
      await direct.flush();
      expect(proxiedUrls).toEqual([]);
      expect(received[0]?.url).toBe('/v1/traces');
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it('honours HTTPS_PROXY via CONNECT tunnel and respects NO_PROXY', async () => {
    const connects: string[] = [];
    const proxy = createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxy.on('connect', (req, socket) => {
      connects.push(req.url ?? '');
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    try {
      const viaProxy = new OtlpSpanExporter({
        endpoint: 'https://collector.invalid:4318',
        flushIntervalMs: 0,
        timeoutMs: 1_000,
        env: { HTTPS_PROXY: proxyUrl },
      });
      await traceMcpToolCall('https-proxied', {}, async () => ({}), {
        exporter: viaProxy,
        env: {},
      });
      await viaProxy.flush();
      expect(connects).toEqual(['collector.invalid:4318']);

      connects.length = 0;
      const bypassed = new OtlpSpanExporter({
        endpoint: 'https://sub.collector.invalid:4318',
        flushIntervalMs: 0,
        timeoutMs: 500,
        env: { HTTPS_PROXY: proxyUrl, NO_PROXY: '.collector.invalid' },
      });
      await traceMcpToolCall('https-bypass', {}, async () => ({}), { exporter: bypassed, env: {} });
      await bypassed.flush();
      expect(connects).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it('logs a non-2xx collector reply only at debug level', async () => {
    const failing = createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('collector overloaded');
    });
    await new Promise<void>((resolve) => failing.listen(0, '127.0.0.1', resolve));
    const failUrl = `http://127.0.0.1:${(failing.address() as AddressInfo).port}`;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      delete process.env.DEBUG;
      delete process.env.MONOMIND_DEBUG;
      const silent = new OtlpSpanExporter({ endpoint: failUrl, flushIntervalMs: 0, env: {} });
      await traceMcpToolCall('fail-silent', {}, async () => ({}), { exporter: silent, env: {} });
      await silent.flush();
      expect(errSpy).not.toHaveBeenCalled();

      const noisy = new OtlpSpanExporter({
        endpoint: failUrl,
        flushIntervalMs: 0,
        env: { MONOMIND_DEBUG: '1' },
      });
      await traceMcpToolCall('fail-debug', {}, async () => ({}), { exporter: noisy, env: {} });
      await noisy.flush();
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy.mock.calls[0].join(' ')).toContain('[monomind-otel]');
      expect(errSpy.mock.calls[0].join(' ')).toContain('503');

      errSpy.mockClear();
      const ok = new OtlpSpanExporter({
        endpoint: baseUrl,
        flushIntervalMs: 0,
        env: { MONOMIND_DEBUG: '1' },
      });
      await traceMcpToolCall('ok-debug', {}, async () => ({}), { exporter: ok, env: {} });
      await ok.flush();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
      await new Promise<void>((resolve) => failing.close(() => resolve()));
    }
  });
});
