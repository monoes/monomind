#!/usr/bin/env node
'use strict';
// The dashboard requests of the shell snippets in commands and skills:
//   node dashboard-post.cjs event '<json>'
//   node dashboard-post.cjs org-stop <org-name>
// Sent to the loopback address in .monomind/control.json, and only to a server
// that proved it is the dashboard paired with the project
// (utils/dashboard-link.cjs); redirects are not followed.
// Exit code: 0 accepted, 1 not sent or refused, 2 wrong arguments.

const { monomindDir } = require('./utils/setup-dir.cjs');
const fs = require('fs');
const path = require('path');
const { dashboardPoster } = require('./utils/dashboard-link.cjs');
const { loopbackOrigin } = require('./utils/token-files.cjs');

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
    const file = path.join(monomindDir(dir), 'control.json');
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
async function post(dir, origin, request) {
  const poster = dashboardPoster([monomindDir(dir)], origin);
  const status = await poster.post(request.path, request.body, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  poster.close();
  return status >= 200 && status < 300;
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
  return (await post(dir, origin, request)) ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  () => process.exit(1),
);
