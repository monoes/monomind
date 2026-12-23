/**
 * How .claude/helpers/control-start.cjs reads and writes the dashboard token
 * and its own state files: regular files only.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  beyondChallenges,
  closeListeners,
  given,
  IMPOSTORS,
  listen,
  writeIdentity,
} from './fake-dashboard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(__dirname, '../../.claude/helpers/control-start.cjs');
const posix = process.platform !== 'win32';
const VALUE = ['fixture', 'pairing', 'value'].join('-');
const ORIGINAL = 'original';

const made = [];
// After all, not after each: the pairing tests run concurrently.
afterAll(async () => {
  await closeListeners();
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-files-'));
  made.push(d);
  return d;
};
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

// The user of these tests: their dashboard's identity key lives here.
const userHome = tmp();
writeIdentity(userHome);

/**
 * A dashboard of another project: its API needs the token, identity does not.
 * `proves` as in fake-dashboard.mjs `listen`; the default is the user's own
 * dashboard holding VALUE.
 */
async function foreignDashboard(identity, { proves = { holds: VALUE }, port } = {}) {
  const served = await listen({
    port,
    proves: proves && ((socket) => (typeof proves === 'function' ? proves(socket) : proves)),
    identity,
    reply: (req, res) => {
      const isIdentity = req.url.startsWith('/api/identity');
      const ok = isIdentity || req.headers['x-monomind-token'] === VALUE;
      res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
      const status = ok ? { pid: process.pid } : { error: 'Unauthorized' };
      res.end(JSON.stringify(isIdentity ? identity() : status));
    },
  });
  const sent = () => served.seen.map((r) => r.headers['x-monomind-token']);
  return { ...served, sent };
}

function run(cwd, env) {
  const child = spawn(process.execPath, [SCRIPT], {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: cwd,
      HOME: userHome,
      USERPROFILE: userHome,
      MONOMIND_SDK_AGENT: '',
      MONOMIND_HOOK_QUIET: '',
      MONOMIND_CONTROL_NO_SPAWN: '1',
      MONOMIND_DASHBOARD_AUTOSTART: '1',
      MONOMIND_MEMORY_PRESSURE_THRESHOLD: '0',
      ...env,
    },
  });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  return new Promise((r) => child.on('close', () => r(out)));
}

/** The confirm step with a child that is gone: it pairs with the server on `port`. */
const pair = (cwd, port) =>
  run(cwd, {
    MONOMIND_CONTROL_CONFIRM_MODE: '1',
    MONOMIND_CONTROL_CONFIRM_PID: '999999999',
    MONOMIND_CONTROL_CONFIRM_PORT: String(port),
    MONOMIND_CONTROL_CONFIRM_REPORT: path.join(cwd, 'bound-report.json'),
    MONOMIND_CONTROL_CONFIRM_NPX: '0',
  });

/** A project, and a server home whose identity names `tokenFile`. */
async function setup(
  tokenFileOf = (home) => path.join(home, '.monomind', 'dashboard-token'),
  options,
) {
  const project = tmp();
  const home = tmp();
  fs.mkdirSync(path.join(home, 'data'));
  write(path.join(home, '.monomind', 'dashboard-token'), VALUE);
  const tokenFile = tokenFileOf(home);
  const served = await foreignDashboard(
    () => ({ pid: process.pid, dir: home, tokenFile }),
    options,
  );
  return { project, home, port: served.port, served };
}

// reason: creates symlinks, which need extra privileges on Windows
describe.skipIf(!posix).concurrent('control-start: pairing writes', () => {
  it('leaves regular token and state files', async () => {
    const { project, home, port } = await setup();
    const targets = [
      path.join(project, '.monomind', 'dashboard-token'),
      path.join(project, '.monomind', 'control.json'),
      path.join(home, 'data', 'known-projects.json'),
    ].map((link) => {
      const target = write(`${link}.target`, ORIGINAL);
      fs.symlinkSync(target, link);
      return target;
    });
    expect(await pair(project, port)).toContain('paired dashboard token');
    for (const t of targets) expect(fs.readFileSync(t, 'utf8'), t).toBe(ORIGINAL);
    const own = path.join(project, '.monomind', 'dashboard-token');
    expect(fs.lstatSync(own).isFile()).toBe(true);
    expect(fs.readFileSync(own, 'utf8')).toBe(VALUE);
    expect(fs.statSync(own).mode & 0o777).toBe(0o600);
  }, 40_000);

  it('leaves its state files readable by the owner only', async () => {
    const { project, home, port } = await setup();
    expect(await pair(project, port)).toContain('paired dashboard token');
    for (const state of [
      path.join(project, '.monomind', 'control.json'),
      path.join(home, 'data', 'known-projects.json'),
    ]) {
      expect(fs.lstatSync(state).isFile(), state).toBe(true);
      expect(fs.statSync(state).mode & 0o777, state).toBe(0o600);
    }
  }, 40_000);

  it('pairs a project whose .monomind is a directory', async () => {
    const { project, port } = await setup();
    const elsewhere = tmp();
    fs.symlinkSync(elsewhere, path.join(project, '.monomind'));
    expect(await pair(project, port)).not.toContain('paired dashboard token');
    expect(fs.existsSync(path.join(elsewhere, 'dashboard-token'))).toBe(false);
  }, 40_000);

  it.each([
    ['another file', (home) => write(path.join(home, 'notes'), VALUE)],
    [
      'a linked token file',
      (home) => {
        const link = path.join(home, '.monomind', 'dashboard-token-1');
        fs.symlinkSync(write(path.join(home, 'notes'), VALUE), link);
        return link;
      },
    ],
    [
      'a file that holds no token',
      (home) => write(path.join(home, '.monomind', 'dashboard-token-1'), '{"a":"b"}'),
    ],
  ])(
    'takes a token file only, not %s',
    async (_name, tokenFileOf) => {
      const { project, port } = await setup(tokenFileOf);
      await pair(project, port);
      expect(fs.existsSync(path.join(project, '.monomind', 'dashboard-token'))).toBe(false);
    },
    40_000,
  );
});

describe.concurrent('control-start: pairing with an unproven server', () => {
  it.each(IMPOSTORS)(
    'does not pair with a listener that %s',
    async (_name, how) => {
      const proves = how && ((socket) => ({ holds: VALUE, ...how(socket) }));
      const { project, home, port, served } = await setup(undefined, { proves });
      const out = await pair(project, port);
      expect(out).not.toContain('paired dashboard token');
      expect(fs.existsSync(path.join(project, '.monomind', 'dashboard-token'))).toBe(false);
      expect(fs.existsSync(path.join(home, 'data', 'known-projects.json'))).toBe(false);
      expect(given(served.seen)).not.toContain(project);
      expect(served.sent().filter(Boolean)).toEqual([]);
    },
    40_000,
  );
});

describe('control-start: the token header', () => {
  const recorded = async (options) => {
    const project = tmp();
    const served = await foreignDashboard(() => ({}), options);
    const { port } = served;
    write(
      path.join(project, '.monomind', 'control.json'),
      JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() }),
    );
    const own = path.join(project, '.monomind', 'dashboard-token');
    return { project, port, served, own };
  };
  const probe = ({ project, port }) => run(project, { MONOMIND_CONTROL_PORT: String(port) });

  it('is read from a regular token file and sent to the proven dashboard', async () => {
    const at = await recorded();
    write(at.own, VALUE);
    expect(await probe(at)).toContain('already running');
    expect(at.served.sent()).toContain(VALUE);
    expect(at.served.sockets.size).toBe(1);
  }, 20_000);

  it.each(IMPOSTORS)(
    'is not sent to a listener that %s',
    async (_name, how) => {
      const proves = how && ((socket) => ({ holds: VALUE, ...how(socket) }));
      const at = await recorded({ proves });
      write(at.own, VALUE);
      const out = await probe(at);
      expect(out).toContain('restarting stale server');
      expect(out).not.toContain('already running');
      expect(at.served.seen.length).toBeGreaterThan(0);
      expect(beyondChallenges(at.served.seen).filter((r) => r.url !== '/api/status')).toEqual([]);
      expect(given(at.served.seen)).not.toContain(VALUE);
    },
    20_000,
  );

  // reason: creates symlinks, which need extra privileges on Windows
  it.skipIf(!posix).each(['symbolic', 'hard'])(
    'uses a regular file only (%s)',
    async (kind) => {
      const at = await recorded();
      const other = write(path.join(at.project, 'notes'), VALUE);
      if (kind === 'hard') fs.linkSync(other, at.own);
      else fs.symlinkSync(other, at.own);
      await probe(at);
      expect(at.served.seen.length + at.served.probes.length).toBeGreaterThan(0);
      expect(at.served.sent().filter(Boolean)).toEqual([]);
    },
    20_000,
  );
});

describe('control-start: adopting a listening server', () => {
  // The scan tries the ten ports above the configured one: a proven listener
  // left by an earlier test on one of them would rightly be adopted.
  beforeEach(closeListeners);

  const adopt = async (options) => {
    const project = tmp();
    write(path.join(project, '.monomind', 'dashboard-token'), VALUE);
    const served = await foreignDashboard(() => ({}), options);
    const started = Date.now();
    const out = await run(project, { MONOMIND_CONTROL_PORT: String(served.port) });
    return { out, served, ms: Date.now() - started };
  };

  it('adopts the proven dashboard', async () => {
    const { out, served } = await adopt();
    expect(out).toContain(`adopted running server on port ${served.port}`);
  }, 20_000);

  it.each(IMPOSTORS)(
    'does not adopt a listener that %s',
    async (_name, how) => {
      const proves = how && ((socket) => ({ holds: VALUE, ...how(socket) }));
      const { out, served } = await adopt({ proves });
      expect(out).not.toContain('adopted running server');
      expect(given(served.seen)).not.toContain(VALUE);
    },
    20_000,
  );

  it('stays within the hook time when every port is silent', async () => {
    const project = tmp();
    write(path.join(project, '.monomind', 'dashboard-token'), VALUE);
    // A run of ports below the ephemeral range: each accepts and never answers.
    const first = 21000 + (process.pid % 5000);
    for (let p = first; p <= first + 10; p++)
      await listen({ port: p, proves: null, reply: () => {} });
    const started = Date.now();
    const out = await run(project, { MONOMIND_CONTROL_PORT: String(first) });
    expect(out).toContain('started Neural Control Room');
    // The hook has 5 s.
    expect(Date.now() - started).toBeLessThan(5000);
  }, 40_000);
});
