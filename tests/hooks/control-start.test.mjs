/**
 * Tests for .claude/helpers/control-start.cjs
 * Spawn-based: script calls process.exit(0) in main().
 * Uses CLAUDE_PROJECT_DIR env to control where control.json is read/written.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IDENTITY, writeIdentity } from './fake-dashboard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(__dirname, '../../.claude/helpers/control-start.cjs');

function run({ cwd, env } = {}) {
  // Remove SDK agent env vars that cause hook scripts to exit silently
  const cleanEnv = { ...process.env };
  delete cleanEnv.MONOMIND_SDK_AGENT;
  delete cleanEnv.MONOMIND_HOOK_QUIET;
  delete cleanEnv.MONOMIND_DASHBOARD_AUTOSTART;

  return spawnSync(process.execPath, [SCRIPT], {
    cwd: cwd || os.tmpdir(),
    encoding: 'utf-8',
    // Only a guard against a hang, kept under the test timeout: one run takes
    // about 1 s, but a stalled disk pushed a run past 8 s, and the kill left
    // the test reading a half-done result.
    timeout: 25_000,
    // MONOMIND_CONTROL_NO_SPAWN: exercise the full flow (status read, adoption
    // probe, lock, control.json write, log lines) WITHOUT spawning a real
    // detached server — real spawns from this suite leaked ~900 orphan server
    // processes on isolated ports and exhausted the machine's process table.
    env: {
      ...cleanEnv,
      CLAUDE_PROJECT_DIR: cwd || os.tmpdir(),
      MONOMIND_CONTROL_NO_SPAWN: '1',
      MONOMIND_HOOK_QUIET: '',
      // #423: auto-start is opt-in. Most tests below exercise the start flow,
      // so they opt in; the opt-in tests override this.
      MONOMIND_DASHBOARD_AUTOSTART: '1',
      // The host's real free memory must not decide these tests: a loaded dev
      // box or CI runner would otherwise trip the memory-pressure guard.
      MONOMIND_MEMORY_PRESSURE_THRESHOLD: '0',
      ...env,
    },
  });
}

function writeControlJson(dir, pid, port = 4242) {
  const statusFile = path.join(dir, '.monomind', 'control.json');
  fs.mkdirSync(path.dirname(statusFile), { recursive: true });
  fs.writeFileSync(
    statusFile,
    JSON.stringify({
      pid,
      port,
      url: `http://localhost:${port}`,
      startedAt: new Date().toISOString(),
    }),
    'utf-8',
  );
}

function readControlJson(dir) {
  const statusFile = path.join(dir, '.monomind', 'control.json');
  return JSON.parse(fs.readFileSync(statusFile, 'utf-8'));
}

let tmpDir;
// Bump per-test so concurrent/successive tests in this file never share a port —
// each "not running" test may cause control-start.cjs to spawn a real, detached
// server process, and reusing the default port 4242 both risks colliding with a
// real control-room daemon already running on the developer's machine and leaks
// a process across test runs on a persistent host (see kill-in-afterEach below).
let portCounter = 0;
function isolatedPort() {
  portCounter += 1;
  return 40000 + (process.pid % 10000) + portCounter;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-test-'));
});

afterEach(() => {
  // run() always sets MONOMIND_CONTROL_NO_SPAWN, so the status-file PID is
  // the short-lived helper subprocess, never a dashboard server this test
  // owns. Killing a PID read back from that file is unsafe: after the helper
  // exits, the OS can reuse it for Vitest's own worker, terminating the test
  // runner with SIGTERM. Tests that explicitly create mock/sentinel children
  // clean those exact ChildProcess instances in their own finally blocks.
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ── opt-in (#423) ────────────────────────────────────────────────────────────

describe('control-start: auto-start is opt-in (#423)', () => {
  function writeDashboardConfig(dir, conf) {
    fs.mkdirSync(path.join(dir, '.monomind'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.monomind', 'dashboard.json'), JSON.stringify(conf));
  }
  const statusFile = () => path.join(tmpDir, '.monomind', 'control.json');

  it('does not start the server and prints nothing without an opt-in', () => {
    const r = run({
      cwd: tmpDir,
      env: { MONOMIND_DASHBOARD_AUTOSTART: '', MONOMIND_CONTROL_PORT: String(isolatedPort()) },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(fs.existsSync(statusFile())).toBe(false);
  });

  it('leaves a recorded server alone without an opt-in', () => {
    const port = isolatedPort();
    writeControlJson(tmpDir, process.pid, port);
    const before = fs.readFileSync(statusFile(), 'utf-8');
    const r = run({ cwd: tmpDir, env: { MONOMIND_DASHBOARD_AUTOSTART: '' } });
    expect(r.stdout).toBe('');
    expect(fs.readFileSync(statusFile(), 'utf-8')).toBe(before);
  });

  it('starts the server when MONOMIND_DASHBOARD_AUTOSTART=1', () => {
    const port = isolatedPort();
    const r = run({
      cwd: tmpDir,
      env: { MONOMIND_DASHBOARD_AUTOSTART: '1', MONOMIND_CONTROL_PORT: String(port) },
    });
    expect(r.stdout).toContain('[control] started Neural Control Room');
    expect(readControlJson(tmpDir).port).toBe(port);
  });

  it('starts the server when .monomind/dashboard.json sets autostart', () => {
    writeDashboardConfig(tmpDir, { autostart: true });
    const r = run({
      cwd: tmpDir,
      env: { MONOMIND_DASHBOARD_AUTOSTART: '', MONOMIND_CONTROL_PORT: String(isolatedPort()) },
    });
    expect(r.stdout).toContain('[control] started Neural Control Room');
    expect(fs.existsSync(statusFile())).toBe(true);
  });

  it('MONOMIND_DASHBOARD_AUTOSTART=0 overrides the project opt-in', () => {
    writeDashboardConfig(tmpDir, { autostart: true });
    const r = run({
      cwd: tmpDir,
      env: { MONOMIND_DASHBOARD_AUTOSTART: '0', MONOMIND_CONTROL_PORT: String(isolatedPort()) },
    });
    expect(r.stdout).toBe('');
    expect(fs.existsSync(statusFile())).toBe(false);
  });
});

// ── already running ──────────────────────────────────────────────────────────

describe('control-start: already running', () => {
  it('never terminates an advisory PID before ownership is confirmed', () => {
    const source = fs.readFileSync(SCRIPT, 'utf-8');
    expect(source).toMatch(/const ownsRecordedProcess\s*=/);
    expect(source).toMatch(
      /if \(ownsRecordedProcess\) \{\s*try \{ process\.kill\(status\.pid, 'SIGTERM'\)/s,
    );
  });

  it('exits 0 when control.json exists with alive pid', () => {
    writeControlJson(tmpDir, process.pid, isolatedPort());
    const r = run({ cwd: tmpDir });
    expect(r.status).toBe(0);
  });

  it('logs "already running on port N (pid M)" when alive pid', () => {
    const port = isolatedPort();
    writeControlJson(tmpDir, process.pid, port);
    const r = run({ cwd: tmpDir });
    expect(r.stdout).toContain(`[control] already running on port ${port}`);
    expect(r.stdout).toContain(`(pid ${process.pid})`);
  });

  it('does not overwrite control.json when already running', () => {
    const port = isolatedPort();
    writeControlJson(tmpDir, process.pid, port);
    run({ cwd: tmpDir });
    const data = readControlJson(tmpDir);
    expect(data.pid).toBe(process.pid);
    expect(data.port).toBe(port);
  });
});

describe('control-start: stale-token pairing self-heals instead of being trusted', () => {
  // Regression: probeStatus() used to collapse "no server there" and
  // "a server answered but rejected our dashboard-token" into the same null
  // result, so a live-but-mismatched server (e.g. left over from a port
  // collision that pushed the real dashboard onto a different port while
  // control.json still pointed at the old one) was indistinguishable from a
  // healthy one — the "already running" check trusted it and exited 0
  // without ever actually being able to talk to it.
  it('treats a 401 from the recorded port as stale and attempts a restart, not "already running"', async () => {
    const { spawn } = await import('node:child_process');
    const port = isolatedPort();
    // run() below uses spawnSync, which blocks this test process's entire
    // event loop until control-start.cjs exits — an in-process
    // http.createServer() mock would never get a chance to answer the very
    // request that spawnSync is synchronously waiting on. The mock server
    // has to live in its own separate process so its event loop keeps
    // running independently of this one being blocked.
    const mockScript = path.join(tmpDir, 'mock401.cjs');
    fs.writeFileSync(
      mockScript,
      `
      const http = require('http');
      const server = http.createServer((req, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid auth token' }));
      });
      server.listen(${port}, '127.0.0.1', () => process.stderr.write('READY'));
    `,
    );
    const mock = spawn(process.execPath, [mockScript], { stdio: ['ignore', 'ignore', 'pipe'] });
    await new Promise((resolve) => mock.stderr.on('data', resolve));
    // control-start.cjs's own staleAuth restart path SIGTERMs the recorded
    // pid — must NOT be this test process's own pid (would kill the test
    // runner). Use a real, alive, harmless child instead.
    const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    try {
      writeControlJson(tmpDir, sentinel.pid, port);
      const r = run({ cwd: tmpDir });
      expect(r.stdout).not.toContain('already running');
      expect(r.stdout).toContain('restarting stale server');
      expect(r.stdout).toContain('rejected our dashboard-token');
    } finally {
      sentinel.kill('SIGTERM');
      mock.kill('SIGTERM');
    }
  });

  // Regression in the fix above: probeStatus() started returning the string
  // 'unauthorized' instead of null for a 401 (needed so the "already
  // running" check above could tell the two apart) — but the separate
  // "adopt an already-listening server" loop in main() only checked
  // `if (live)`, and a non-empty string is truthy in JS. So it "adopted" a
  // 401-rejecting server exactly like a healthy one: `live.pid` is
  // undefined on a string, so `writeStatus(live.pid || 0, p)` wrote pid:0
  // into control.json and printed "adopted running server (pid unknown)" —
  // silently leaving the mismatch in place instead of moving past it.
  it('does not adopt a 401-rejecting server as if it were healthy', async () => {
    const { spawn } = await import('node:child_process');
    const port = isolatedPort();
    const mockScript = path.join(tmpDir, 'mock401-adopt.cjs');
    fs.writeFileSync(
      mockScript,
      `
      const http = require('http');
      const server = http.createServer((req, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid auth token' }));
      });
      server.listen(${port}, '127.0.0.1', () => process.stderr.write('READY'));
    `,
    );
    const mock = spawn(process.execPath, [mockScript], { stdio: ['ignore', 'ignore', 'pipe'] });
    await new Promise((resolve) => mock.stderr.on('data', resolve));
    try {
      // No control.json written — main() reaches the adopt loop directly,
      // which scans MONOMIND_CONTROL_PORT (== port here) for a live server.
      const r = run({ cwd: tmpDir, env: { MONOMIND_CONTROL_PORT: String(port) } });
      expect(r.stdout).not.toContain('adopted running server');
      const data = readControlJson(tmpDir);
      expect(data.pid).not.toBe(0);
    } finally {
      mock.kill('SIGTERM');
    }
  });
});

// ── not running ──────────────────────────────────────────────────────────────

describe('control-start: not running', () => {
  // Every test in this block causes control-start.cjs to spawn a real,
  // detached server process on the default port 4242 unless given an
  // isolated one — see isolatedPort() and the kill-in-afterEach above.

  it('exits 0 when no control.json exists', () => {
    const r = run({ cwd: tmpDir, env: { MONOMIND_CONTROL_PORT: String(isolatedPort()) } });
    expect(r.status).toBe(0);
  });

  it('writes control.json when no prior status', () => {
    run({ cwd: tmpDir, env: { MONOMIND_CONTROL_PORT: String(isolatedPort()) } });
    const statusFile = path.join(tmpDir, '.monomind', 'control.json');
    expect(fs.existsSync(statusFile)).toBe(true);
  });

  it('replaces control.json whole, so a reader never sees it half-written', () => {
    writeControlJson(tmpDir, 999999999, isolatedPort()); // a dead server's record
    const kept = path.join(tmpDir, 'kept.json');
    fs.linkSync(path.join(tmpDir, '.monomind', 'control.json'), kept);
    const before = fs.readFileSync(kept, 'utf-8');
    const port = isolatedPort();
    run({ cwd: tmpDir, env: { MONOMIND_CONTROL_PORT: String(port) } });
    expect(readControlJson(tmpDir).port).toBe(port);
    // A write in place would have emptied and refilled the file its readers hold.
    expect(fs.readFileSync(kept, 'utf-8')).toBe(before);
  });

  it('control.json contains pid, port, url, startedAt', () => {
    const port = isolatedPort();
    run({ cwd: tmpDir, env: { MONOMIND_CONTROL_PORT: String(port) } });
    const data = readControlJson(tmpDir);
    expect(data).toHaveProperty('pid');
    expect(data).toHaveProperty('port', port);
    expect(data).toHaveProperty('url', `http://localhost:${port}`);
    expect(data).toHaveProperty('startedAt');
  });

  it('logs "started Neural Control Room" when spawning new process', () => {
    const r = run({ cwd: tmpDir, env: { MONOMIND_CONTROL_PORT: String(isolatedPort()) } });
    expect(r.stdout).toContain('[control] started Neural Control Room');
  });

  it('exits 0 when control.json has a dead pid', () => {
    // Use a PID that's extremely unlikely to be alive, and an isolated port —
    // on the default port 4242 a real control-room daemon could be adopted
    // instead of a new one spawned, and afterEach's cleanup would then kill
    // that real, unrelated server.
    const port = isolatedPort();
    writeControlJson(tmpDir, 9999999, port);
    const r = run({ cwd: tmpDir, env: { MONOMIND_CONTROL_PORT: String(port) } });
    expect(r.status).toBe(0);
  });

  it('writes new control.json when old pid is dead', () => {
    const port = isolatedPort();
    writeControlJson(tmpDir, 9999999, port);
    run({ cwd: tmpDir, env: { MONOMIND_CONTROL_PORT: String(port) } });
    const data = readControlJson(tmpDir);
    // New pid should differ from the dead one
    expect(data.pid).not.toBe(9999999);
  });
});

describe('control-start: confirmPort timeout budget (#142)', () => {
  // MONOMIND_CONTROL_NO_SPAWN short-circuits before findCliPath()/confirmPort()
  // ever run, and a real npx-fallback spawn takes 3-12s+ (the exact bug this
  // covers) — too slow/flaky for a unit test. Assert on the source instead:
  // the npx-fallback branch (cmd isn't process.execPath) must get a longer
  // confirmPort budget than every other branch, which spawns node directly
  // against an already-resolved path and pays no npx-resolve cost.
  it('gives the npx-fallback path a longer confirmPort budget than the direct-spawn paths', () => {
    const src = fs.readFileSync(SCRIPT, 'utf-8');
    expect(src).toMatch(/isNpxFallback\s*=\s*cmd\s*!==\s*process\.execPath/);
    const match = src.match(/CONFIRM_ATTEMPTS\s*=\s*isNpxFallback\s*\?\s*(\d+)\s*:\s*(\d+)/);
    expect(match).not.toBeNull();
    const [npxAttempts, directAttempts] = match.slice(1).map(Number);
    expect(npxAttempts).toBeGreaterThan(directAttempts);
    // #142: cold npx resolve measured at ~12.4s — budget must clear that.
    expect(npxAttempts * 500).toBeGreaterThanOrEqual(25_000);
  });
});

describe('control-start: BOUND_REPORT identity check survives shell:true (#143)', () => {
  // Same real-spawn-too-slow constraint as #142's test. Under shell:true
  // (#141's Windows fix), child.pid is the wrapping cmd.exe's pid, not the
  // real server's — a `rep.pid === child.pid` comparison against the
  // server-reported pid can never succeed on that path, no matter the
  // timeout (#143). Assert the check no longer depends on child.pid, and
  // that control.json gets the real, server-reported pid instead.
  it('confirms ownership from BOUND_REPORT alone, not a child.pid match', () => {
    const src = fs.readFileSync(SCRIPT, 'utf-8');
    expect(src).not.toMatch(/rep\.pid\s*===\s*child\.pid/);
    expect(src).toMatch(/writeStatus\(rep\.pid,\s*rep\.port\)/);
  });
});

describe('control-start: confirmPort waits on liveness, not a fixed budget (#142 follow-up)', () => {
  // A live child that simply hasn't reported yet (npm/AV contention on a
  // freshly-written node_modules right after install — measured once at
  // ~142s vs the normal ~5-9s) must not be killed just because
  // CONFIRM_ATTEMPTS elapsed. Assert CONFIRM_ATTEMPTS is now only a minimum
  // grace period before liveness is checked, bounded by an absolute
  // ceiling — not the hard budget itself.
  it('only gives up early, before the hard ceiling, once the child has actually exited', () => {
    const src = fs.readFileSync(SCRIPT, 'utf-8');
    expect(src).toMatch(/attempt\s*<\s*HARD_CEILING_ATTEMPTS/);
    // childPid, not child.pid: runConfirm (see #144 below) takes a plain pid
    // number, since it runs in its own process and no longer has the
    // original ChildProcess object to read .pid off of.
    expect(src).toMatch(/attempt\s*>=\s*CONFIRM_ATTEMPTS\s*&&\s*!isPidAlive\(childPid\)/);
    const ceilingMatch = src.match(/HARD_CEILING_ATTEMPTS\s*=\s*(\d+)/);
    expect(ceilingMatch).not.toBeNull();
    const hardCeilingAttempts = Number(ceilingMatch[1]);
    const budgetMatch = src.match(/CONFIRM_ATTEMPTS\s*=\s*isNpxFallback\s*\?\s*(\d+)\s*:\s*\d+/);
    const npxAttempts = Number(budgetMatch[1]);
    // The ceiling must be strictly larger than the npx-fallback grace period,
    // or it isn't a safety net at all — just the same budget renamed.
    expect(hardCeilingAttempts).toBeGreaterThan(npxAttempts);
  });
});

describe('control-start: foreign-server pairing works without lsof (Windows regression)', () => {
  // Regression: the "adopt a foreign project's dashboard server" pairing step
  // (dashboard-token copy + known-projects.json self-registration) used to
  // resolve the foreign server's pid/project-dir by shelling out to `lsof`
  // (`lsof -ti :<port> -sTCP:LISTEN` then `lsof -a -p <pid> -d cwd -Fn`).
  // `lsof` doesn't exist on Windows, so on Windows this pairing NEVER
  // succeeded — control.json stayed stuck at pid:0 forever and
  // dashboard-token was never refreshed after the shared server restarted,
  // silently 401ing every subsequent event/hook call from the adopting
  // project. fetchForeignServerInfo() replaces both lsof calls with a
  // portable HTTP round trip — GET /api/identity for pid, dir and the token
  // FILE, which it then reads — that works on every platform. The page no
  // longer embeds the token for anything but a logged-in browser, so the
  // mock's GET / carries none.
  it('pairs dashboard-token and known-projects.json via HTTP only, using a dead childPid to force the foreign-server path', async () => {
    const { spawn } = await import('node:child_process');
    const mockAuth = 'fixture-' + 'pairing-test-value';
    const serverHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-serverhome-'));
    // Real server homes always have a data/ dir (packaged with the CLI) —
    // pre-create it so this test doesn't hit an unrelated missing-dir ENOENT.
    fs.mkdirSync(path.join(serverHomeDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(serverHomeDir, '.monomind'), { recursive: true });
    const tokenFile = path.join(serverHomeDir, '.monomind', 'dashboard-token');
    fs.writeFileSync(tokenFile, mockAuth, { mode: 0o600 });

    // The mock is the user's own dashboard: it proves it holds this identity
    // key and the token (utils/dashboard-link.cjs).
    const userHome = path.join(tmpDir, 'home');
    writeIdentity(userHome);

    const mockScript = path.join(tmpDir, 'mock-foreign-server.cjs');
    fs.writeFileSync(
      mockScript,
      `
      const crypto = require('crypto');
      const http = require('http');
      const proof = (req) => {
        const challenge = new URL(req.url, 'http://127.0.0.1').searchParams.get('challenge');
        if (!challenge) return undefined;
        const { localPort, remoteAddress, remotePort } = req.socket;
        const mac = (key, label) => crypto.createHmac('sha256', key)
          .update([label, localPort, remoteAddress + ':' + remotePort, challenge].join(String.fromCharCode(10)))
          .digest('hex');
        return {
          identity: mac(Buffer.from('${IDENTITY.toString('hex')}', 'hex'), 'monomind-dashboard-identity'),
          pairing: mac(${JSON.stringify(mockAuth)}, 'monomind-dashboard-pairing'),
        };
      };
      const server = http.createServer((req, res) => {
        const url = req.url.split('?')[0];
        if (url === '/') {
          res.writeHead(401, { 'Content-Type': 'text/html' });
          res.end('<main>Open the dashboard from your terminal</main>');
          return;
        }
        if (url === '/api/status') {
          // Like the real server: the API needs the token; identity does not.
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid auth token' }));
          return;
        }
        if (url === '/api/identity') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ pid: process.pid, dir: ${JSON.stringify(serverHomeDir)}, tokenFile: ${JSON.stringify(tokenFile)}, proof: proof(req) }));
          return;
        }
        res.writeHead(404); res.end('Not found');
      });
      server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));
    `,
    );
    const mock = spawn(process.execPath, [mockScript], { stdio: ['ignore', 'pipe', 'inherit'] });
    // The system picks a free port; a guessed one may belong to another program.
    const port = await new Promise((resolve, reject) => {
      mock.stdout.once('data', (d) => resolve(Number(d)));
      mock.once('exit', (code) => reject(new Error(`mock server exited with ${code}`)));
    });

    const boundReportPath = path.join(tmpDir, `.bound-report-${port}.json`);
    try {
      // childPid deliberately dead + not npx-fallback (CONFIRM_ATTEMPTS=20,
      // 500ms/attempt) so runConfirm gives up on "is this our own child"
      // after ~10s and falls into the sawForeignOnDefault pairing branch.
      const r = spawnSync(process.execPath, [SCRIPT], {
        cwd: tmpDir,
        encoding: 'utf-8',
        timeout: 35000,
        env: {
          ...process.env,
          CLAUDE_PROJECT_DIR: tmpDir,
          MONOMIND_HOOK_QUIET: '',
          HOME: userHome,
          USERPROFILE: userHome,
          MONOMIND_CONTROL_CONFIRM_MODE: '1',
          MONOMIND_CONTROL_CONFIRM_PID: '999999999',
          MONOMIND_CONTROL_CONFIRM_PORT: String(port),
          MONOMIND_CONTROL_CONFIRM_REPORT: boundReportPath,
          MONOMIND_CONTROL_CONFIRM_NPX: '0',
        },
      });

      expect(r.stdout).toContain(
        'paired dashboard token and registered this project with the shared server',
      );

      const dstTok = path.join(tmpDir, '.monomind', 'dashboard-token');
      expect(fs.readFileSync(dstTok, 'utf-8')).toBe(mockAuth);

      const kpFile = path.join(serverHomeDir, 'data', 'known-projects.json');
      const known = JSON.parse(fs.readFileSync(kpFile, 'utf-8'));
      expect(known).toContain(tmpDir);
      // …and the project is registered for the dashboard's ?dir= routes.
      const record = path.join(
        userHome,
        '.monomind',
        'dashboard-auth',
        'trusted-projects',
        createHash('sha256').update(path.resolve(tmpDir)).digest('hex'),
      );
      expect(fs.readFileSync(record, 'utf-8')).toBe(path.resolve(tmpDir));
    } finally {
      mock.kill('SIGTERM');
      fs.rmSync(serverHomeDir, { recursive: true, force: true });
    }
  }, 40000);
});

describe('control-start: confirmation runs detached from the hook-invoked process (#144)', () => {
  // The SessionStart hook that invokes this script has only a 5s timeout
  // (settings.json), far short of what confirmPort/runConfirm can
  // legitimately need (up to HARD_CEILING_ATTEMPTS's ~5 min). Awaiting
  // confirmation inline meant the hook almost always got the process killed
  // mid-wait before #142/#143's own fixes ever got a chance to run — control
  // .json stayed stuck on its pre-confirmation optimistic guess every time
  // resolution took longer than ~4.5s, which per #142's own measurements is
  // the common case, not the exception. Confirmation now runs in a second,
  // fully independent detached process instead, so the hook-invoked process
  // can write the optimistic status and exit immediately — matching this
  // file's own module docstring ("exits immediately after spawning").
  it('spawns a detached confirm-mode process and returns without awaiting it', () => {
    const src = fs.readFileSync(SCRIPT, 'utf-8');
    expect(src).toMatch(/MONOMIND_CONTROL_CONFIRM_MODE:\s*'1'/);
    expect(src).toMatch(/detached:\s*true/);
    // main() must not itself await runConfirm/confirmPort — it hands off and
    // returns. There should be no `await runConfirm` or `await confirmPort`
    // left anywhere in the file.
    expect(src).not.toMatch(/await\s+(runConfirm|confirmPort)\(/);
  });
});

describe('control-start: memory-pressure guard', () => {
  it('skips with a visible line and no status write when free memory is below the threshold', () => {
    // A threshold above 1 makes any free ratio count as critical.
    const r = run({ cwd: tmpDir, env: { MONOMIND_MEMORY_PRESSURE_THRESHOLD: '1.1' } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('[control] skipping — memory pressure');
    expect(fs.existsSync(path.join(tmpDir, '.monomind', 'control.json'))).toBe(false);
  });

  it('proceeds when the threshold is 0, whatever the host memory', () => {
    const r = run({ cwd: tmpDir });
    expect(r.stdout).not.toContain('memory pressure');
  });
});
