'use strict';
// The one way anything reaches the dashboard: a single connection whose other
// end proved, before anything is sent over it, that it is the user's own
// dashboard and holds the project's token. Used by the hook helpers and, from
// the packaged copy, by the CLI (src/utils/dashboard-endpoint.ts). The
// server's side of the formulas is ui/human-auth.mjs.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { loopbackOrigin, readTokenFile } = require('./token-files.cjs');

// The user's dashboard identity key: written by the user's own dashboard, kept
// from org roles with the rest of that directory, and never sent anywhere.
const IDENTITY_KEY = ['.monomind', 'dashboard-auth', 'identity-key'];
const IDENTITY_KEY_BYTES = 32;
const MAX_PROOF_BYTES = 64 * 1024;
const MAX_ANSWER_BYTES = 1024 * 1024;
// A connection idle this long is replaced: the server closes one after 5 s.
const IDLE_LIMIT_MS = 2000;

const isOwnFile = (st) => st.isFile() && st.nlink === 1;

function readIdentityKey(home = os.homedir()) {
  let fd;
  try {
    const file = path.join(home, ...IDENTITY_KEY);
    if (!isOwnFile(fs.lstatSync(file))) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!isOwnFile(st) || st.size !== IDENTITY_KEY_BYTES) return null;
    if (process.getuid && st.uid !== process.getuid()) return null;
    return fs.readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The tokens for `origin`'s port held in the `.monomind` directories `dirs`. A
 *  server that is not a project's primary writes dashboard-token-<port>. */
function dashboardTokens(dirs, origin) {
  let port = '';
  try {
    port = new URL(origin).port;
  } catch {
    return [];
  }
  const names = port ? [`dashboard-token-${port}`, 'dashboard-token'] : ['dashboard-token'];
  return dirs.flatMap((dir) =>
    names.map((name) => readTokenFile(path.join(dir, name))).filter(Boolean),
  );
}

/** An agent holding one connection to `port` that never opens a second one. */
function singleConnection(port) {
  const link = { agent: new http.Agent({ keepAlive: true, maxSockets: 1 }), socket: null };
  link.agent.createConnection = (_options, done) => {
    if (link.socket) {
      process.nextTick(done, new Error('the verified connection is closed'));
      return undefined;
    }
    // The address the dashboard binds, whatever name the url used.
    link.socket = net.connect({ host: '127.0.0.1', port });
    link.socket.once('connect', () => {
      link.local = `${link.socket.localAddress}:${link.socket.localPort}`;
    });
    return link.socket;
  };
  link.close = () => {
    link.agent.destroy();
    link.socket?.destroy();
  };
  return link;
}

/** Resolves to the response; redirects are returned, never followed. */
function exchange(link, port, { method = 'GET', path: at, headers = {}, body, signal }) {
  return new Promise((resolve, reject) => {
    if (link.socket?.destroyed) throw new Error('the verified connection is closed');
    const length = body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) };
    const req = http.request(
      {
        agent: link.agent,
        host: '127.0.0.1',
        port,
        method,
        path: at,
        headers: { ...headers, ...length },
        signal,
      },
      resolve,
    );
    req.on('error', reject);
    req.end(body);
  });
}

function readText(res, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) return chunks.push(chunk);
      reject(new Error('answer too large'));
      res.destroy();
    });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
    // Settles nothing after 'end' did.
    res.on('close', () => reject(new Error('answer cut short')));
  });
}

function isProof(given, key, label, connection, challenge) {
  const expected = crypto
    .createHmac('sha256', key)
    .update(`${label}\n${connection}\n${challenge}`)
    .digest('hex');
  return (
    typeof given === 'string' &&
    given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))
  );
}

/**
 * Asks whatever holds `port`, over `link`, to prove on a fresh random challenge
 * that it is this user's dashboard (identity key). The proof names both ends of
 * this connection, so no other listener can pass a challenge on. Resolves to
 * `{ identity, connection, challenge }`, or null for a server that did not.
 */
async function askIdentity(link, port, signal) {
  const challenge = crypto.randomBytes(32).toString('hex');
  const res = await exchange(link, port, {
    path: `/api/identity?challenge=${challenge}`,
    signal,
  });
  const text = await readText(res, MAX_PROOF_BYTES);
  let identity;
  try {
    identity = res.statusCode === 200 ? JSON.parse(text) : null;
  } catch {
    return null;
  }
  const proof = identity?.proof;
  // Read after the answer: the dashboard creates the key when first asked.
  const key = readIdentityKey();
  if (!proof || !key || !link.local) return null;
  const connection = `${port}\n${link.local}`;
  if (!isProof(proof.identity, key, 'monomind-dashboard-identity', connection, challenge))
    return null;
  return { identity, connection, challenge };
}

/** The port of a plain http origin on this machine, else 0: the dashboard serves
 *  nothing else, so nothing else can prove itself. */
function provablePort(origin) {
  if (!loopbackOrigin(origin)) return 0;
  const url = new URL(origin);
  return url.protocol === 'http:' ? Number(url.port || 80) : 0;
}

/**
 * Whether the program at `origin` proves it is this user's own dashboard,
 * whatever project it serves: what making a login link for it needs. Rejects
 * when nothing answers or `signal` aborts.
 */
async function isOwnDashboard(origin, { signal } = {}) {
  const port = provablePort(origin);
  if (!port) return false;
  const link = singleConnection(port);
  try {
    return Boolean(await askIdentity(link, port, signal));
  } finally {
    link.close();
  }
}

/**
 * Connect to the dashboard at `origin` and have it prove, before anything else
 * is sent, that it is this user's dashboard (identity key) and holds one of
 * `tokens`, this project's. Only a random challenge is sent. The proofs name
 * both ends of this connection, so no other listener can pass a challenge on.
 *
 * Resolves to a session on that same connection, or null, with nothing left
 * open, for a server that did not prove both (also: no token, or an address that
 * is not plain http on this machine, when nothing is contacted). Rejects when
 * nothing answers or `signal` aborts.
 *
 * The session has `origin`, `token`, `identity` (the server's answer),
 * `send()` (resolves to the response stream), `request()` (resolves to
 * `{ status, text }`), `isOpen()` and `close()`. Requests carry the token and
 * fail once the connection is gone: it is never opened again.
 */
async function openDashboard(origin, tokens, { signal } = {}) {
  const port = tokens.length ? provablePort(origin) : 0;
  if (!port) return null;
  const link = singleConnection(port);
  let session = null;
  try {
    const answer = await askIdentity(link, port, signal);
    if (!answer) return null;
    const { identity, connection, challenge } = answer;
    const { proof } = identity;
    const token = tokens.find((t) =>
      isProof(proof.pairing, t, 'monomind-dashboard-pairing', connection, challenge),
    );
    if (!token) return null;

    let used = Date.now();
    const send = ({ headers, ...request }) =>
      exchange(link, port, {
        ...request,
        headers: { ...headers, 'x-monomind-token': token },
      });
    session = {
      origin: `http://127.0.0.1:${port}`,
      token,
      identity,
      send,
      async request({ limit = MAX_ANSWER_BYTES, ...options }) {
        const answer = await send(options);
        const body = await readText(answer, limit);
        used = Date.now();
        return { status: answer.statusCode, text: body };
      },
      isOpen: () => !link.socket.destroyed && Date.now() - used < IDLE_LIMIT_MS,
      close: link.close,
    };
    return session;
  } finally {
    if (!session) link.close();
  }
}

/**
 * Posts to the dashboard at `url` that is paired with the `.monomind`
 * directories `dirs`, one at a time over a proven connection. `post()` resolves
 * to the status code, or null when nothing was delivered: no token, no proof, no
 * answer, or `signal` aborted. It never rejects and never prints.
 */
function dashboardPoster(dirs, url) {
  const origin = loopbackOrigin(url);
  let session = null;
  let queue = Promise.resolve();
  const close = () => {
    session?.close();
    session = null;
  };
  const deliver = async (at, body, signal) => {
    try {
      if (!origin) return null;
      if (session && !session.isOpen()) close();
      session ??= await openDashboard(origin, dashboardTokens(dirs, origin), { signal });
      if (!session) return null;
      const headers = body ? { 'Content-Type': 'application/json' } : {};
      return (await session.request({ method: 'POST', path: at, headers, body, signal })).status;
    } catch {
      close();
      return null;
    }
  };
  return {
    post(at, body = '', { signal } = {}) {
      const delivery = queue.then(() => deliver(at, body, signal));
      queue = delivery;
      return delivery;
    },
    close,
  };
}

module.exports = { dashboardPoster, dashboardTokens, isOwnDashboard, openDashboard };
