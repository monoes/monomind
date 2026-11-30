'use strict';
// The dashboard token files and the helper's own state files in a project:
// read and written as regular files, never through a link. Also the addresses a
// token may be sent to. The CLI's copy of the reading and address rules is
// src/utils/dashboard-endpoint.ts (dashboard-token-senders.test.ts). And the
// check a server passes before the prompt hook sends it anything: its side of
// the formulas is ui/human-auth.mjs (dashboard-identity-proof.test.ts).

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOKEN_NAME = /^dashboard-token(-\d+)?$/;
// One word, as the server writes it: nothing structured is taken for a token.
const TOKEN_VALUE = /^[A-Za-z0-9._~-]{1,256}$/;
const MAX_TOKEN_BYTES = 512;

function isLink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

const isOwnFile = (st) => st.isFile() && st.nlink === 1;

/** The token in `file`, or '' unless it is a regular, singly linked file with a
 *  token file's name and content. */
function readTokenFile(file) {
  let fd;
  try {
    if (!TOKEN_NAME.test(path.basename(file)) || !isOwnFile(fs.lstatSync(file))) return '';
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!isOwnFile(st) || st.size > MAX_TOKEN_BYTES) return '';
    const value = fs.readFileSync(fd, 'utf8').trim();
    return TOKEN_VALUE.test(value) ? value : '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Put `data` at `file` as a new regular file: a link there is replaced, and
 *  what it pointed to stays as it was. */
function writeRegularFile(file, data, mode = 0o666) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode, flag: 'wx' });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The origin of `raw` when it is an http(s) address of this machine's loopback
 *  interface without credentials, else ''. The dashboard binds 127.0.0.1, and
 *  nothing meant for it goes anywhere else. */
function loopbackOrigin(raw) {
  try {
    const u = new URL(String(raw));
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
    return LOOPBACK_HOSTS.has(u.hostname) ? u.origin : '';
  } catch {
    return '';
  }
}

// The user's dashboard identity key: written by the user's own dashboard, kept
// from org roles with the rest of that directory, and never sent anywhere.
const IDENTITY_KEY = ['.monomind', 'dashboard-auth', 'identity-key'];
const IDENTITY_KEY_BYTES = 32;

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

function isProof(given, key, label, port, challenge) {
  const expected = crypto
    .createHmac('sha256', key)
    .update(`${label}\n${port}\n${challenge}`)
    .digest('hex');
  return (
    typeof given === 'string' &&
    given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))
  );
}

/**
 * Have the server on `origin`'s port prove, before anything is sent to it, that
 * it is this user's dashboard (identity key) and holds one of `tokens`, this
 * project's. Only a random challenge is sent. The address is the IPv4 loopback
 * one the dashboard binds, whatever name `origin` uses, and the proofs name the
 * port, so no other listener can pass a challenge on.
 *
 * Resolves to `{ origin, token }` to use, or null for a server that did not
 * prove both. Rejects when nothing answers (or `signal` aborts).
 */
async function verifyDashboard(origin, tokens, { signal } = {}) {
  const url = new URL(origin);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const base = `${url.protocol}//127.0.0.1:${port}`;
  const challenge = crypto.randomBytes(32).toString('hex');
  const res = await fetch(`${base}/api/identity?challenge=${challenge}`, {
    redirect: 'error',
    signal,
  });
  const text = await res.text();
  let proof;
  try {
    proof = res.ok ? JSON.parse(text).proof : null;
  } catch {
    return null;
  }
  // Read after the answer: the dashboard creates the key when first asked.
  const key = readIdentityKey();
  if (!proof || !key) return null;
  if (!isProof(proof.identity, key, 'monomind-dashboard-identity', port, challenge)) return null;
  const token = tokens.find((t) =>
    isProof(proof.pairing, t, 'monomind-dashboard-pairing', port, challenge),
  );
  return token ? { origin: base, token } : null;
}

module.exports = { isLink, loopbackOrigin, readTokenFile, verifyDashboard, writeRegularFile };
