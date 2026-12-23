/**
 * Loopback listeners for the suites of the dashboard senders: one that passes
 * the check in utils/dashboard-link.cjs and ones that do not. Each records what
 * reaches it.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

export const PAIRED = 'paired-value';
export const IDENTITY = crypto.randomBytes(32);

/** The user's identity key, as their dashboard keeps it under `home`. */
export function writeIdentity(home, key = IDENTITY) {
  const dir = path.join(home, '.monomind', 'dashboard-auth');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'identity-key'), key);
}

/** The proofs of a server asked `url` over the connection `socket`. */
export function proofs(url, socket, { holds = PAIRED, key = IDENTITY, port, peerPort } = {}) {
  const challenge = new URL(url, 'http://127.0.0.1').searchParams.get('challenge');
  const at = port ?? socket.localPort;
  const peer = `${socket.remoteAddress}:${peerPort ?? socket.remotePort}`;
  const mac = (secret, label) =>
    crypto
      .createHmac('sha256', secret)
      .update(`${label}\n${at}\n${peer}\n${challenge}`)
      .digest('hex');
  return {
    identity: mac(key, 'monomind-dashboard-identity'),
    pairing: mac(holds, 'monomind-dashboard-pairing'),
  };
}

/** The ways a listener can fail the check. */
export const IMPOSTORS = [
  ['answers anything', null],
  ['holds the token but not the identity key', () => ({ key: crypto.randomBytes(32) })],
  ['has the identity key but another token', () => ({ holds: 'another-value' })],
  ['passes on a proof made for another port', (socket) => ({ port: socket.localPort + 1 })],
  [
    'passes on a proof made for another connection',
    (socket) => ({ peerPort: socket.remotePort + 1 }),
  ],
];

/** A bare health check, as another process on this host sends to a port that was
 *  a dashboard's before the system reused it. It carries nothing to protect, so
 *  `listen` keeps it in `probes`, apart from `seen` and `sockets`. */
const isStrayProbe = (r) =>
  r.method === 'GET' &&
  r.url === '/api/status' &&
  // No length or encoding header either, so there is no body.
  Object.keys(r.headers).every((h) => h === 'host' || h === 'connection');

const open = [];

/** Close every listener this file started. */
export async function closeListeners() {
  await Promise.all(
    open.splice(0).map((server) => {
      if (!server.listening) return null;
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    }),
  );
}

/**
 * A listener on `host`. `proves` says what it proves: options for `proofs`, or
 * a function of the socket returning them; null proves nothing. `identity` adds
 * fields to its /api/identity answer. `reply(req, res, body)` answers every
 * other request (and, when it proves nothing, the identity one too).
 */
export async function listen({
  proves = {},
  identity = {},
  reply = (_req, res) => res.end('{}'),
  host = '127.0.0.1',
  port = 0,
} = {}) {
  const seen = [];
  const probes = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (isStrayProbe(req)) {
      probes.push(req.url);
      return reply(req, res, '');
    }
    sockets.add(req.socket);
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        peerPort: req.socket.remotePort,
      });
      if (proves && req.url.startsWith('/api/identity')) {
        const how = typeof proves === 'function' ? proves(req.socket) : proves;
        const extra = typeof identity === 'function' ? identity() : identity;
        res.end(
          JSON.stringify({ pid: process.pid, ...extra, proof: proofs(req.url, req.socket, how) }),
        );
        return;
      }
      reply(req, res, body);
    });
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, host, done);
  });
  open.push(server);
  const at = server.address().port;
  return { server, seen, probes, sockets, port: at, url: `http://127.0.0.1:${at}` };
}

/** The user's own dashboard, holding the project's token. */
export const genuine = (options) => listen(options);

/** A listener failing the check the way `IMPOSTORS` entry `how` says. */
export const impostor = (how, options) => listen({ ...options, proves: how });

/** The requests that are more than a bare challenge. */
export const beyondChallenges = (seen) =>
  seen.filter(
    (r) =>
      !(
        r.method === 'GET' &&
        /^\/api\/identity(\?challenge=[0-9a-f]{64})?$/.test(r.url) &&
        r.body === '' &&
        !('x-monomind-token' in r.headers)
      ),
  );

/** What a listener must never have been given. */
export const given = (seen) => JSON.stringify(seen);
