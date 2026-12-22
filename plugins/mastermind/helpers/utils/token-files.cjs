'use strict';
// The dashboard token files and the helper's own state files in a project:
// read and written as regular files, never through a link. Also the addresses a
// token may be sent to. The check a server passes before anything is sent to it
// is utils/dashboard-link.cjs.

const crypto = require('crypto');
const fs = require('fs');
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
 *  what it pointed to stays as it was. Owner-only unless `mode` says otherwise. */
function writeRegularFile(file, data, mode = 0o600) {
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

module.exports = { isLink, loopbackOrigin, readTokenFile, writeRegularFile };
