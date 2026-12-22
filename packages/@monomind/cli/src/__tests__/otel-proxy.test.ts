// Proxy handling of the OTLP exporter: tunnel use and env spellings.
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { OtlpSpanExporter, resolveProxyUrl } from '../telemetry/otel-exporter.js';
import { traceMcpToolCall } from '../telemetry/otel-hooks.js';

async function exportOneSpan(endpoint: string, env: NodeJS.ProcessEnv): Promise<void> {
  const exporter = new OtlpSpanExporter({ endpoint, env, flushIntervalMs: 0, timeoutMs: 1_000 });
  await traceMcpToolCall('proxied', {}, async () => ({}), { exporter, env: {} });
  await exporter.flush();
}

/** A proxy that accepts CONNECT and records the first byte sent through the tunnel. */
async function tunnelProxy() {
  const connects: string[] = [];
  const firstBytes: number[] = [];
  const sockets: Socket[] = [];
  const server = createServer();
  server.on('connect', (req, socket: Socket) => {
    connects.push(req.url ?? '');
    sockets.push(socket);
    socket.on('error', () => {});
    socket.once('data', (d: Buffer) => {
      firstBytes.push(d[0]);
      socket.destroy();
    });
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    connects,
    firstBytes,
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('OTLP exporter proxy support', () => {
  it('sends the TLS handshake through the CONNECT tunnel', async () => {
    const proxy = await tunnelProxy();
    try {
      await exportOneSpan('https://collector.invalid:4318', {
        HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
      });
      expect(proxy.connects).toEqual(['collector.invalid:4318']);
      expect(proxy.firstBytes).toEqual([0x16]); // TLS handshake record
    } finally {
      await proxy.close();
    }
  });

  it('accepts a proxy without a scheme and brackets an IPv6 CONNECT target', async () => {
    const proxy = await tunnelProxy();
    try {
      await exportOneSpan('https://[2001:db8::1]:4318', {
        HTTPS_PROXY: `127.0.0.1:${proxy.port}`,
      });
      expect(proxy.connects).toEqual(['[2001:db8::1]:4318']);
      expect(proxy.firstBytes).toEqual([0x16]);
    } finally {
      await proxy.close();
    }
  });

  it('treats *.domain in NO_PROXY like .domain', () => {
    const env = { HTTP_PROXY: 'http://p:3128', NO_PROXY: '*.corp.example' };
    expect(resolveProxyUrl(new URL('http://otel.corp.example:4318'), env)).toBeNull();
    expect(resolveProxyUrl(new URL('http://otel.other.example:4318'), env)).toBe('http://p:3128');
  });
});
