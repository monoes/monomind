// packages/@monomind/cli/__tests__/orgrt/egress-proxy.test.ts
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import { connect as netConnect, createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OrgBus } from '../../src/orgrt/bus.js';
import {
  EgressProxyServer,
  type DialTarget,
} from '../../src/orgrt/egress-proxy.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { httpViaProxy } from './egress-proxy-client.js';

function connectViaProxy(
  proxyPort: number,
  authority: string,
  payload?: string,
): Promise<{ statusLine: string; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(proxyPort, '127.0.0.1', () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let raw = '';
    let headersDone = false;
    let statusLine = '';
    let rest = '';
    sock.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
      if (!headersDone) {
        const idx = raw.indexOf('\r\n\r\n');
        if (idx === -1) return;
        headersDone = true;
        statusLine = raw.slice(0, raw.indexOf('\r\n'));
        rest = raw.slice(idx + 4);
        if (statusLine.includes(' 200 ') && payload) {
          sock.write(payload);
        }
      } else {
        rest += chunk.toString('utf8');
      }
    });
    sock.on('end', () => resolve({ statusLine, body: rest }));
    sock.on('error', reject);
  });
}

describe('EgressProxyServer with local fake upstream', () => {
  const servers: Array<Server | TcpServer> = [];
  const proxies: EgressProxyServer[] = [];
  const buses: OrgBus[] = [];

  afterEach(async () => {
    await Promise.all(proxies.map((p) => p.stop()));
    proxies.length = 0;
    await Promise.all(
      servers.map((s) => new Promise<void>((r) => s.close(() => r()))),
    );
    servers.length = 0;
    await Promise.all(buses.map((b) => b.seal()));
    buses.length = 0;
  });

  async function startFakeHttpUpstream() {
    let seenProxyHeader: string | undefined = 'unset';
    let seenBody = '';
    const srv = createHttpServer((req, res) => {
      seenProxyHeader = req.headers['proxy-authorization'] as string | undefined;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seenBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            url: req.url,
            host: req.headers.host,
            echo: seenBody,
          }),
        );
      });
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return { port, getSeenProxyHeader: () => seenProxyHeader };
  }

  async function startFakeTcpEchoUpstream() {
    let dialed = 0;
    const srv = createTcpServer((socket) => {
      dialed++;
      socket.on('data', (chunk) => {
        socket.write(Buffer.concat([Buffer.from('UPSTREAM:'), chunk]));
        socket.end();
      });
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return { port, getDialed: () => dialed };
  }

  function makeBus() {
    const dir = mkdtempSync(join(tmpdir(), 'egress-bus-'));
    const bus = new OrgBus('acme', 'run-1', dir);
    buses.push(bus);
    return bus;
  }

  it('forwards allowed HTTP requests to the local fake upstream and strips proxy headers', async () => {
    const upstream = await startFakeHttpUpstream();
    const bus = makeBus();
    const dialTarget: DialTarget = () => ({ host: '127.0.0.1', port: upstream.port });
    const proxy = new EgressProxyServer({
      org: 'acme',
      role: 'dev',
      allowDomains: ['allowed.example'],
      bus,
      dialTarget,
    });
    proxies.push(proxy);
    await proxy.start();

    const res = await httpViaProxy(proxy.port(), 'http://allowed.example/v1/items?a=1', {
      method: 'POST',
      headers: {
        host: 'allowed.example',
        'content-type': 'text/plain',
        'proxy-authorization': 'Basic secret',
      },
      body: 'hello-upstream',
    });

    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body);
    expect(parsed).toEqual({
      ok: true,
      url: '/v1/items?a=1',
      host: 'allowed.example',
      echo: 'hello-upstream',
    });
    expect(upstream.getSeenProxyHeader()).toBeUndefined();
  });

  it('blocks disallowed HTTP hosts with 403 and logs an actionable hint on OrgBus', async () => {
    const upstream = await startFakeHttpUpstream();
    const bus = makeBus();
    const events: ReturnType<OrgBus['emit']>[] = [];
    bus.subscribe((e) => events.push(e));
    const proxy = new EgressProxyServer({
      org: 'acme',
      role: 'dev',
      allowDomains: ['allowed.example'],
      bus,
      dialTarget: () => ({ host: '127.0.0.1', port: upstream.port }),
    });
    proxies.push(proxy);
    await proxy.start();

    const res = await httpViaProxy(proxy.port(), 'http://exfil.evil.test/steal');
    expect(res.status).toBe(403);
    expect(res.body).toContain('exfil.evil.test');
    expect(res.body).toContain('monomind org sign acme');

    const blocked = events.find((e) => e.reason === 'egress-blocked');
    expect(blocked).toBeDefined();
    expect(blocked?.type).toBe('audit');
    expect(blocked?.from).toBe('dev');
    expect(blocked?.decision).toBe('deny');
    expect(blocked?.msg).toContain('exfil.evil.test');
    expect(blocked?.msg).toContain('policy.network.allowDomains');
    expect(blocked?.msg).toContain('monomind org sign acme');
    expect(blocked?.data?.host).toBe('exfil.evil.test');
    expect(String(blocked?.data?.hint ?? '')).toContain('exfil.evil.test');
  });

  it('relays allowed HTTPS CONNECT tunnels to the local fake upstream', async () => {
    const upstream = await startFakeTcpEchoUpstream();
    const bus = makeBus();
    const proxy = new EgressProxyServer({
      org: 'acme',
      role: 'dev',
      allowDomains: ['*.trusted.example'],
      bus,
      dialTarget: () => ({ host: '127.0.0.1', port: upstream.port }),
    });
    proxies.push(proxy);
    await proxy.start();

    const res = await connectViaProxy(proxy.port(), 'api.trusted.example:443', 'ping-tls');
    expect(res.statusLine).toMatch(/^HTTP\/1\.1 200 /);
    expect(res.body).toBe('UPSTREAM:ping-tls');
    expect(upstream.getDialed()).toBe(1);
  });

  it('blocks disallowed HTTPS CONNECT targets without dialing upstream and logs on OrgBus', async () => {
    const upstream = await startFakeTcpEchoUpstream();
    const bus = makeBus();
    const events: ReturnType<OrgBus['emit']>[] = [];
    bus.subscribe((e) => events.push(e));
    const proxy = new EgressProxyServer({
      org: 'acme',
      role: 'qa',
      allowDomains: ['allowed.example'],
      bus,
      dialTarget: () => ({ host: '127.0.0.1', port: upstream.port }),
    });
    proxies.push(proxy);
    await proxy.start();

    const res = await connectViaProxy(proxy.port(), 'secret.exfil.example:443');
    expect(res.statusLine).toMatch(/^HTTP\/1\.1 403 /);
    expect(upstream.getDialed()).toBe(0);

    const blocked = events.find((e) => e.reason === 'egress-blocked');
    expect(blocked?.from).toBe('qa');
    expect(blocked?.decision).toBe('deny');
    expect(blocked?.data?.host).toBe('secret.exfil.example');
    expect(blocked?.data?.port).toBe(443);
    expect(blocked?.data?.protocol).toBe('https');
    expect(blocked?.msg).toContain('monomind org sign acme');
  });

  it('rejects malformed CONNECT targets containing userinfo smuggling with 400', async () => {
    const bus = makeBus();
    const proxy = new EgressProxyServer({
      org: 'acme',
      role: 'dev',
      allowDomains: ['allowed.example'],
      bus,
    });
    proxies.push(proxy);
    await proxy.start();

    const res = await connectViaProxy(proxy.port(), 'allowed.example@evil.example:443');
    expect(res.statusLine).toMatch(/^HTTP\/1\.1 400 /);
  });

  async function proxyTo(handler: Parameters<typeof createHttpServer>[1], timeoutMs?: number) {
    const srv = createHttpServer(handler);
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const { port } = srv.address() as { port: number };
    const proxy = new EgressProxyServer({
      org: 'acme',
      role: 'dev',
      allowDomains: ['allowed.example'],
      dialTarget: () => ({ host: '127.0.0.1', port }),
      connectTimeoutMs: timeoutMs,
    });
    proxies.push(proxy);
    await proxy.start();
    return proxy;
  }

  it('applies the connect timeout to connecting only, not to a slow HTTP response', async () => {
    const proxy = await proxyTo((_req, res) => {
      setTimeout(() => res.end('slow-ok'), 300);
    }, 100);
    const res = await httpViaProxy(proxy.port(), 'http://allowed.example/');
    expect(res).toMatchObject({ status: 200, body: 'slow-ok' });
  });

  it('ends the client response when the upstream drops mid-body', async () => {
    const proxy = await proxyTo((_req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('partial', () => res.socket?.destroy());
    });
    const outcome = await new Promise<string>((resolve) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: proxy.port(), path: 'http://allowed.example/' },
        (res) => {
          res.resume();
          res.once('close', () => resolve(res.complete ? 'complete' : 'aborted'));
        },
      );
      req.end();
    });
    expect(outcome).toBe('aborted');
  });

  it('denies every host when allowDomains is empty', async () => {
    const upstream = await startFakeHttpUpstream();
    const bus = makeBus();
    const proxy = new EgressProxyServer({
      org: 'acme',
      role: 'dev',
      allowDomains: [],
      bus,
      dialTarget: () => ({ host: '127.0.0.1', port: upstream.port }),
    });
    proxies.push(proxy);
    await proxy.start();

    const res = await httpViaProxy(proxy.port(), 'http://anything.example/');
    expect(res.status).toBe(403);
  });
});
