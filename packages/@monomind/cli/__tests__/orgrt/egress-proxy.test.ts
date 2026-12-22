// packages/@monomind/cli/__tests__/orgrt/egress-proxy.test.ts
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import { connect as netConnect, createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgBus } from '../../src/orgrt/bus.js';
import {
  egressProxyEnv,
  EgressProxyServer,
  type DialTarget,
} from '../../src/orgrt/egress-proxy.js';
import { Mailbox } from '../../src/orgrt/mailbox.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { buildClaudeRestrictions } from '../../src/orgrt/role-sandbox-restrictions.js';
import { runOneSession } from '../../src/orgrt/session-run.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

function httpViaProxy(
  proxyPort: number,
  targetUrl: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: opts.method ?? 'GET',
        path: targetUrl,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          }),
        );
      },
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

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

describe('egressProxyEnv and session-run injection', () => {
  const buses: OrgBus[] = [];
  afterEach(async () => {
    await Promise.all(buses.map((b) => b.seal()));
    buses.length = 0;
  });

  it('builds HTTP_PROXY/HTTPS_PROXY, merges NO_PROXY for localhost, and sets NODE_USE_ENV_PROXY', () => {
    const env = egressProxyEnv('http://127.0.0.1:43210', { NO_PROXY: 'internal.local' });
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:43210');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:43210');
    expect(env.http_proxy).toBe('http://127.0.0.1:43210');
    expect(env.https_proxy).toBe('http://127.0.0.1:43210');
    expect(env.NO_PROXY).toContain('localhost');
    expect(env.NO_PROXY).toContain('127.0.0.1');
    expect(env.NO_PROXY).toContain('::1');
    expect(env.NO_PROXY).toContain('internal.local');
    expect(env.NODE_USE_ENV_PROXY).toBe('1');
  });

  it('does NOT inject egress proxy env when role leaves policy.network unset (open default)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egress-sess-open-'));
    const bus = new OrgBus('acme', 'run-open', dir);
    buses.push(bus);
    const def = OrgDefSchema.parse({
      name: 'acme',
      roles: [{ id: 'dev', title: 'Dev', type: 'boss', runtime: 'vercel' }],
    });
    const role = def.roles[0];
    let capturedEnv: Record<string, string> | undefined;
    const runner: AgentRunner = {
      name: 'mock',
      async *run(args: AgentRunArgs) {
        capturedEnv = args.env;
        yield { type: 'result', subtype: 'success', text: 'done' };
      },
    };
    const mailbox = new Mailbox();
    mailbox.close();

    await runOneSession({
      org: 'acme',
      role,
      def,
      bus,
      policy: new PolicyEngine(role.id, role.policy ?? {}, bus, dir),
      mailbox,
      cwd: dir,
      orgRoot: dir,
      runner,
      ensureRoleDeps: () => ({ checked: [], installed: [], failed: [] }),
      deliver: async () => 'ok',
    });

    expect(capturedEnv?.HTTP_PROXY).toBe(process.env.HTTP_PROXY);
    expect(capturedEnv?.HTTPS_PROXY).toBe(process.env.HTTPS_PROXY);
  });

  it('starts the egress proxy, injects HTTP_PROXY/HTTPS_PROXY into the role env, blocks disallowed hosts on OrgBus, and shuts down after session end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egress-sess-strict-'));
    const bus = new OrgBus('acme', 'run-strict', dir);
    buses.push(bus);
    const events: ReturnType<OrgBus['emit']>[] = [];
    bus.subscribe((e) => events.push(e));

    const upstream = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok-from-local');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const upstreamPort = (upstream.address() as { port: number }).port;

    try {
      const def = OrgDefSchema.parse({
        name: 'acme',
        roles: [
          {
            id: 'dev',
            title: 'Dev',
            type: 'boss',
            runtime: 'vercel',
            policy: {
              network: {
                allowDomains: [`127.0.0.1:${upstreamPort}`],
              },
            },
          },
        ],
      });
      const role = def.roles[0];
      let capturedProxyUrl: string | undefined;
      let allowedStatus = 0;
      let allowedBody = '';
      let blockedStatus = 0;

      const runner: AgentRunner = {
        name: 'mock',
        async *run(args: AgentRunArgs) {
          capturedProxyUrl = args.env?.HTTP_PROXY;
          expect(args.env?.HTTPS_PROXY).toBe(capturedProxyUrl);
          const proxyPort = Number(new URL(capturedProxyUrl!).port);
          const okRes = await httpViaProxy(proxyPort, `http://127.0.0.1:${upstreamPort}/hello`);
          allowedStatus = okRes.status;
          allowedBody = okRes.body;
          const denyRes = await httpViaProxy(proxyPort, 'http://blocked.invalid/nope');
          blockedStatus = denyRes.status;
          yield { type: 'result', subtype: 'success', text: 'done' };
        },
      };

      const mailbox = new Mailbox();
      mailbox.close();

      await runOneSession({
        org: 'acme',
        role,
        def,
        bus,
        policy: new PolicyEngine(role.id, role.policy ?? {}, bus, dir),
        mailbox,
        cwd: dir,
        orgRoot: dir,
        runner,
        ensureRoleDeps: () => ({ checked: [], installed: [], failed: [] }),
        deliver: async () => 'ok',
      });

      expect(capturedProxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(allowedStatus).toBe(200);
      expect(allowedBody).toBe('ok-from-local');
      expect(blockedStatus).toBe(403);
      expect(
        events.some(
          (e) =>
            e.reason === 'egress-blocked' &&
            e.from === 'dev' &&
            e.data?.host === 'blocked.invalid',
        ),
      ).toBe(true);

      // Proxy must be stopped after the session exits.
      const closedPort = Number(new URL(capturedProxyUrl!).port);
      await expect(httpViaProxy(closedPort, 'http://blocked.invalid/after')).rejects.toThrow();
    } finally {
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it('forwards resolved policy.network allowDomains into Claude SDK sandbox network config when policy.sandbox.allowedDomains is unset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'egress-sdk-sandbox-'));
    const guard = { level: 'read' as const, dir, env: {}, protectedGitDirs: [] };

    const open = buildClaudeRestrictions(guard, undefined, { cwd: dir, platform: 'linux' }, true);
    expect((open.sandbox as { network: { allowedDomains: string[] } }).network.allowedDomains).toEqual(['*']);

    const restricted = buildClaudeRestrictions(
      guard,
      undefined,
      { cwd: dir, platform: 'linux', egressAllowDomains: ['api.anthropic.com', 'registry.npmjs.org'] },
      true,
    );
    expect(
      (restricted.sandbox as { network: { allowedDomains: string[] } }).network.allowedDomains,
    ).toEqual(['api.anthropic.com', 'registry.npmjs.org']);

    const explicitOverride = buildClaudeRestrictions(
      guard,
      { allowedDomains: ['only.sandbox.example'] },
      { cwd: dir, platform: 'linux', egressAllowDomains: ['api.anthropic.com'] },
      true,
    );
    expect(
      (explicitOverride.sandbox as { network: { allowedDomains: string[] } }).network.allowedDomains,
    ).toEqual(['only.sandbox.example']);
  });
});
