// packages/@monomind/cli/src/orgrt/egress-proxy.ts
/**
 * Lightweight host-side HTTP / HTTPS CONNECT allowlist proxy for org roles
 * that configure `policy.network.allowDomains` (or `policy.network.presets`).
 *
 * - Default stays OPEN: roles without `policy.network` get no proxy and no
 *   proxy environment variables (zero behaviour change for existing orgs).
 * - Injected via `HTTP_PROXY` / `HTTPS_PROXY` (and lowercase equivalents +
 *   `NODE_USE_ENV_PROXY=1`), with `NO_PROXY` preserving loopback for local
 *   org daemon / MCP traffic.
 * - Blocked hostnames return `403 Forbidden` and emit an `egress-blocked`
 *   audit event on `OrgBus` with an actionable allowlist + `org sign` hint.
 */

import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect as netConnect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { OrgBus } from './bus.js';
import {
  domainMatchesPattern,
  normalizeHost,
  resolveRoleEgressAllowlist,
} from './egress-proxy-presets.js';
import type { OrgDef, OrgRole, ProviderConfig } from './types.js';

export type DialTarget = (
  host: string,
  port: number,
  protocol: 'http' | 'https',
) => { host: string; port: number };

export interface EgressBlockedInfo {
  host: string;
  port: number;
  method: string;
  protocol: 'http' | 'https';
  role: string;
  hint: string;
}

export interface EgressProxyOptions {
  org: string;
  role: string;
  allowDomains: readonly string[];
  bus?: OrgBus;
  /** Test seam: redirect outbound dials (e.g. fake domains → local loopback server). */
  dialTarget?: DialTarget;
  /** Optional observer called on every blocked request (in addition to `bus`). */
  onBlocked?: (info: EgressBlockedInfo) => void;
  /** Outbound connect timeout in ms (default 15_000). */
  connectTimeoutMs?: number;
}

const HOP_BY_HOP_HEADERS = new Set([
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'keep-alive',
  'te',
  'trailer',
]);

/** Build the actionable operator hint shown on OrgBus and in 403 responses. */
export function egressAllowHint(org: string, role: string, host: string): string {
  return `add "${host}" to roles[${role}].policy.network.allowDomains in .monomind/orgs/${org}.json and run \`monomind org sign ${org}\``;
}

/** Parse a `CONNECT` authority (`host:port` or `[ipv6]:port`). Rejects userinfo,
 *  whitespace, paths, and invalid ports so host smuggling fails closed with 400. */
export function parseConnectAuthority(
  raw: string | undefined,
): { host: string; port: number } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null;

  let hostPart: string;
  let portPart: string;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close === -1 || trimmed[close + 1] !== ':') return null;
    hostPart = trimmed.slice(1, close);
    portPart = trimmed.slice(close + 2);
  } else {
    const colon = trimmed.lastIndexOf(':');
    if (colon <= 0 || trimmed.indexOf(':') !== colon) return null;
    hostPart = trimmed.slice(0, colon);
    portPart = trimmed.slice(colon + 1);
  }

  if (!/^\d+$/.test(portPart)) return null;
  const port = Number(portPart);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const host = normalizeHost(hostPart);
  if (!host) return null;
  return { host, port };
}

/** Parse an incoming HTTP proxy request's target URL. */
function parseHttpTarget(req: IncomingMessage): { url: URL; host: string; port: number } | null {
  const rawUrl = req.url ?? '';
  let parsed: URL;
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)) {
      parsed = new URL(rawUrl);
    } else if (typeof req.headers.host === 'string' && req.headers.host.trim()) {
      parsed = new URL(
        rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`,
        `http://${req.headers.host}`,
      );
    } else {
      return null;
    }
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  const host = normalizeHost(parsed.hostname);
  if (!host) return null;
  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { url: parsed, host, port };
}

export class EgressProxyServer {
  private server: Server | undefined;
  private boundPort = 0;
  private readonly sockets = new Set<Duplex>();
  private readonly allowDomains: readonly string[];
  private blockedTotal = 0;

  constructor(private readonly opts: EgressProxyOptions) {
    this.allowDomains = [...opts.allowDomains];
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = createHttpServer((req, res) => this.handleHttp(req, res));
    this.server.on('connect', (req, socket, head) => this.handleConnect(req, socket, head));
    this.server.on('connection', (sock) => {
      this.sockets.add(sock);
      sock.once('close', () => this.sockets.delete(sock));
    });
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    this.boundPort = typeof addr === 'object' && addr ? addr.port : 0;
  }

  port(): number {
    return this.boundPort;
  }

  url(): string {
    return `http://127.0.0.1:${this.boundPort}`;
  }

  blockedCount(): number {
    return this.blockedTotal;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    for (const sock of this.sockets) {
      try {
        sock.destroy();
      } catch {
        /* already closed */
      }
    }
    this.sockets.clear();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private isAllowed(host: string, port: number): boolean {
    return this.allowDomains.some((pattern) => domainMatchesPattern(pattern, host, port));
  }

  private recordBlocked(
    host: string,
    port: number,
    method: string,
    protocol: 'http' | 'https',
  ): string {
    this.blockedTotal++;
    const hint = egressAllowHint(this.opts.org, this.opts.role, host);
    const info: EgressBlockedInfo = {
      host,
      port,
      method,
      protocol,
      role: this.opts.role,
      hint,
    };
    this.opts.bus?.emit({
      type: 'audit',
      from: this.opts.role,
      decision: 'deny',
      reason: 'egress-blocked',
      msg: `egress blocked ${method} ${host}:${port} — to allow, ${hint}`,
      data: { host, port, method, protocol, role: this.opts.role, hint },
    });
    this.opts.onBlocked?.(info);
    return hint;
  }

  private handleHttp(clientReq: IncomingMessage, clientRes: ServerResponse): void {
    const target = parseHttpTarget(clientReq);
    if (!target) {
      clientRes.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      clientRes.end('[monomind-egress] malformed proxy request URL\n');
      return;
    }

    if (!this.isAllowed(target.host, target.port)) {
      const hint = this.recordBlocked(target.host, target.port, clientReq.method ?? 'GET', 'http');
      clientRes.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      clientRes.end(
        `[monomind-egress] blocked outbound HTTP request to ${target.host}:${target.port} (role: ${this.opts.role}) — to allow, ${hint}\n`,
      );
      return;
    }

    const headers: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(clientReq.headers)) {
      if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
      headers[k] = v;
    }
    // Pin Host header to the validated target URL authority to prevent Host smuggling.
    headers.host = target.url.host;

    const dial = this.opts.dialTarget?.(target.host, target.port, 'http') ?? {
      host: target.host,
      port: target.port,
    };
    const pathWithQuery = `${target.url.pathname}${target.url.search}`;
    const upstreamReq = httpRequest(
      {
        hostname: dial.host,
        port: dial.port,
        path: pathWithQuery,
        method: clientReq.method,
        headers,
        // A fresh socket per request, so the connect timer below always sees 'connect'.
        agent: false,
      },
      (upstreamRes) => {
        clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
        // pipe() does not end the client when the upstream drops mid-body.
        upstreamRes.on('error', () => clientRes.destroy());
      },
    );

    // Connect only: a slow or streaming response must not be cut off.
    upstreamReq.once('socket', (sock) => {
      const timer = setTimeout(
        () => upstreamReq.destroy(new Error('upstream timeout')),
        this.opts.connectTimeoutMs ?? 15_000,
      );
      sock.once('connect', () => clearTimeout(timer));
      sock.once('close', () => clearTimeout(timer));
    });
    clientRes.once('close', () => upstreamReq.destroy());
    upstreamReq.on('error', () => {
      try {
        if (!clientRes.headersSent) {
          clientRes.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        }
        clientRes.end('[monomind-egress] upstream connection failed\n');
      } catch {
        /* client already closed */
      }
    });
    clientReq.pipe(upstreamReq);
  }

  private handleConnect(req: IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    this.sockets.add(clientSocket);
    clientSocket.once('close', () => this.sockets.delete(clientSocket));

    const target = parseConnectAuthority(req.url);
    if (!target) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }

    if (!this.isAllowed(target.host, target.port)) {
      const hint = this.recordBlocked(target.host, target.port, 'CONNECT', 'https');
      const body = `[monomind-egress] blocked outbound CONNECT to ${target.host}:${target.port} (role: ${this.opts.role}) — to allow, ${hint}\n`;
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      return;
    }

    const dial = this.opts.dialTarget?.(target.host, target.port, 'https') ?? {
      host: target.host,
      port: target.port,
    };
    const upstreamSocket: Socket = netConnect({
      host: dial.host,
      port: dial.port,
    });
    this.sockets.add(upstreamSocket);
    upstreamSocket.once('close', () => this.sockets.delete(upstreamSocket));
    upstreamSocket.setTimeout(this.opts.connectTimeoutMs ?? 15_000, () => {
      upstreamSocket.destroy(new Error('connect timeout'));
    });

    let established = false;
    upstreamSocket.once('connect', () => {
      established = true;
      upstreamSocket.setTimeout(0);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    const tearDown = () => {
      try {
        upstreamSocket.destroy();
      } catch {
        /* ignore */
      }
      try {
        clientSocket.destroy();
      } catch {
        /* ignore */
      }
    };

    upstreamSocket.on('error', () => {
      if (!established) {
        try {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        } catch {
          /* ignore */
        }
      }
      tearDown();
    });
    clientSocket.on('error', tearDown);
  }
}

const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1'];

/** Environment variables injected into a role session when its egress proxy is active.
 *  The host's NO_PROXY is replaced, not merged: its entries (or `*`) would
 *  connect directly, past the allowlist. */
export function egressProxyEnv(
  proxyUrl: string,
  parentEnv: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): Record<string, string> {
  const noProxy = LOOPBACK_NO_PROXY.join(',');
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    ...(parentEnv.NODE_USE_ENV_PROXY === undefined ? { NODE_USE_ENV_PROXY: '1' } : {}),
  };
}

export interface RoleEgressProxy {
  proxy: EgressProxyServer;
  allowDomains: string[];
  env: Record<string, string>;
  close(): Promise<void>;
}

/** Start a host-side egress allowlist proxy for a role session when `policy.network`
 *  configures `allowDomains` or `presets` (and the role is not running with active
 *  `policy.access: 'full'`). Returns undefined, not a promise, when egress is open
 *  (default), so the caller adds no await to an unrestricted session. */
export function startRoleEgressProxy(args: {
  org: string;
  role: OrgRole;
  def?: OrgDef;
  providerCfg?: ProviderConfig;
  cwd: string;
  orgRoot?: string;
  bus: OrgBus;
  fullAccess?: boolean;
  parentEnv?: NodeJS.ProcessEnv;
}): Promise<RoleEgressProxy> | undefined {
  if (args.fullAccess) return undefined;
  const resolved = resolveRoleEgressAllowlist(args.role, args.def, {
    resolvedProvider: args.providerCfg,
    cwd: args.orgRoot ?? args.cwd,
  });
  if (!resolved.enabled) return undefined;
  return launchProxy(args, resolved.allowDomains);
}

async function launchProxy(
  args: Parameters<typeof startRoleEgressProxy>[0],
  allowDomains: string[],
): Promise<RoleEgressProxy> {
  const proxy = new EgressProxyServer({
    org: args.org,
    role: args.role.id,
    allowDomains,
    bus: args.bus,
  });
  await proxy.start();
  const url = proxy.url();
  args.bus.emit({
    type: 'audit',
    from: args.role.id,
    reason: 'egress-proxy-started',
    msg: `egress allowlist proxy listening on ${url} (${allowDomains.length} allowed pattern(s))`,
    data: { port: proxy.port(), allowDomains },
  });
  return {
    proxy,
    allowDomains,
    env: egressProxyEnv(url, args.parentEnv ?? process.env),
    close: () => proxy.stop(),
  };
}
