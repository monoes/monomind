#!/usr/bin/env node
'use strict';
// The dashboard requests of the shell snippets in commands and skills:
//   node dashboard-post.cjs event '<json>'
//   node dashboard-post.cjs org-stop <org-name>
// Sent to the loopback address in .monomind/control.json with the project's
// dashboard credential (utils/token-files.cjs); redirects are not followed.
// Exit code: 0 accepted, 1 not sent or refused, 2 wrong arguments.

const fs = require('fs');
const path = require('path');
const { loopbackOrigin, readTokenFile } = require('./utils/token-files.cjs');

const DEFAULT_URL = 'http://localhost:4242';
const MAX_CONTROL_BYTES = 64 * 1024;
const TIMEOUT_MS = 5000;
const ORG_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const USAGE = "usage: dashboard-post.cjs event '<json>' | org-stop <org-name>";

/** As `git rev-parse --show-toplevel`: the nearest directory with a .git entry,
 *  else `from`. */
function projectDir(from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (dir === path.dirname(dir)) return from;
  }
}

function controlUrl(dir) {
  try {
    const file = path.join(dir, '.monomind', 'control.json');
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_CONTROL_BYTES) return DEFAULT_URL;
    return JSON.parse(fs.readFileSync(file, 'utf8')).url || DEFAULT_URL;
  } catch {
    return DEFAULT_URL;
  }
}

function requestFor([action, value, ...rest]) {
  if (rest.length > 0 || !value) return null;
  if (action === 'event') return { path: '/api/mastermind/event', body: value };
  if (action === 'org-stop' && ORG_NAME.test(value)) {
    return { path: `/api/orgs/${value}/stop`, body: '' };
  }
  return null;
}

/** Resolves true when the dashboard answered with a 2xx status. */
function post(origin, authHdr, request) {
  const url = new URL(origin);
  const transport = require(url.protocol === 'https:' ? 'https' : 'http');
  return new Promise((resolve) => {
    const req = transport.request(
      {
        method: 'POST',
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || undefined,
        path: request.path,
        // A connection of its own: no proxy settings of the shared agent.
        agent: false,
        headers: {
          ...(request.body ? { 'Content-Type': 'application/json' } : {}),
          'Content-Length': Buffer.byteLength(request.body),
          ...(authHdr ? { 'x-monomind-token': authHdr } : {}),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 300);
      },
    );
    req.on('error', () => resolve(false));
    req.setTimeout(TIMEOUT_MS, () => {
      req.destroy();
      resolve(false);
    });
    req.end(request.body);
  });
}

async function main(args) {
  const request = requestFor(args);
  if (!request) {
    console.error(USAGE);
    return 2;
  }
  const dir = projectDir(process.cwd());
  const origin = loopbackOrigin(controlUrl(dir));
  if (!origin) {
    console.error('dashboard-post: control.json url is not a loopback address; nothing sent');
    return 1;
  }
  const authHdr = readTokenFile(path.join(dir, '.monomind', 'dashboard-token'));
  return (await post(origin, authHdr, request)) ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  () => process.exit(1),
);
