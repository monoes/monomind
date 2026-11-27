/**
 * How .claude/helpers/control-start.cjs reads and writes the dashboard token
 * and its own state files: regular files only.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(__dirname, '../../.claude/helpers/control-start.cjs');
const posix = process.platform !== 'win32';
const VALUE = ['fixture', 'pairing', 'value'].join('-');
const ORIGINAL = 'original';

const made = [];
const servers = [];
// After all, not after each: the pairing tests run concurrently.
afterAll(() => {
  for (const s of servers.splice(0)) s.close();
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

/** A dashboard of another project: its API needs the token, identity does not. */
async function foreignDashboard(identity) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers['x-monomind-token']);
    const isIdentity = req.url === '/api/identity';
    res.writeHead(isIdentity ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(isIdentity ? identity() : { error: 'Unauthorized' }));
  });
  await new Promise((r) => server.listen(0, 'localhost', r));
  servers.push(server);
  return { port: server.address().port, seen };
}

function run(cwd, env) {
  const child = spawn(process.execPath, [SCRIPT], {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: cwd,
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
async function setup(tokenFileOf = (home) => path.join(home, '.monomind', 'dashboard-token')) {
  const project = tmp();
  const home = tmp();
  fs.mkdirSync(path.join(home, 'data'));
  write(path.join(home, '.monomind', 'dashboard-token'), VALUE);
  const tokenFile = tokenFileOf(home);
  const { port } = await foreignDashboard(() => ({ pid: process.pid, dir: home, tokenFile }));
  return { project, home, port };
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

// reason: creates symlinks, which need extra privileges on Windows
describe.skipIf(!posix)('control-start: the token header', () => {
  const recorded = async () => {
    const project = tmp();
    const { port, seen } = await foreignDashboard(() => ({}));
    write(
      path.join(project, '.monomind', 'control.json'),
      JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() }),
    );
    const own = path.join(project, '.monomind', 'dashboard-token');
    return { project, port, seen, own };
  };
  const probe = ({ project, port }) => run(project, { MONOMIND_CONTROL_PORT: String(port) });

  it('is read from a regular token file', async () => {
    const at = await recorded();
    write(at.own, VALUE);
    await probe(at);
    expect(at.seen).toContain(VALUE);
  }, 20_000);

  it.each(['symbolic', 'hard'])(
    'uses a regular file only (%s)',
    async (kind) => {
      const at = await recorded();
      const other = write(path.join(at.project, 'notes'), VALUE);
      if (kind === 'hard') fs.linkSync(other, at.own);
      else fs.symlinkSync(other, at.own);
      await probe(at);
      expect(at.seen.length).toBeGreaterThan(0);
      expect(at.seen.filter(Boolean)).toEqual([]);
    },
    20_000,
  );
});
