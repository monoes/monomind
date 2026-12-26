// packages/@monoes/monobrowse/src/__tests__/org-browser-leases.test.ts
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { closeOrgBrowsers, getLaunchedPid, launchBrowser } from '../browser/browser.js';
import { processStartId } from '../browser/org-leases.js';
import { sessionProfileDirPath } from '../browser/profile-dir.js';

const fixtureDirs: string[] = [];
const extraPids: number[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  fixtureDirs.push(dir);
  return dir;
}

function makeOwnedProfile(): string {
  const dir = sessionProfileDirPath(randomUUID().slice(0, 8));
  mkdirSync(dir, { recursive: true });
  fixtureDirs.push(dir);
  return dir;
}

const WATCHDOG = `const parent = process.ppid;
setInterval(() => {
  try {
    if (process.ppid !== parent) process.exit(0);
    process.kill(parent, 0);
  } catch { process.exit(0); }
}, 1000).unref();
setTimeout(() => process.exit(0), 60000).unref();
`;

/** Write an executable fake Chrome script that records its argv, serves CDP
 *  /json/version + /json/list + optional WebSocket Browser.close, and writes
 *  DevToolsActivePort for port 0. */
function makeFakeChrome(
  dir: string,
  opts: {
    argvOut?: string;
    browserId?: string;
    respondToClose?: boolean;
    hangCdpAfterLaunch?: boolean;
  } = {},
): string {
  const script = join(dir, 'fake-chrome.mjs');
  const wsPath = require.resolve('ws');
  const browserId = opts.browserId ?? '11111111-2222-3333-4444-555555555555';
  const respondToClose = opts.respondToClose !== false;
  const hangCdpAfterLaunch = opts.hangCdpAfterLaunch === true;
  writeFileSync(
    script,
    `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { WebSocketServer } = require(${JSON.stringify(wsPath)});
${WATCHDOG}
const args = process.argv.slice(2);
const argvOut = ${JSON.stringify(opts.argvOut ?? '')};
if (argvOut) writeFileSync(argvOut, JSON.stringify(args), 'utf8');
const portArg = args.find((a) => a.startsWith('--remote-debugging-port='))?.split('=')[1] ?? '0';
const userDataDir = args.find((a) => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length) ?? '';
const requestedPort = Number(portArg);
const browserId = ${JSON.stringify(browserId)};
let servedFirst = false;
const server = createServer((req, res) => {
  if (${JSON.stringify(hangCdpAfterLaunch)} && servedFirst) {
    return;
  }
  const addr = server.address();
  const bound = typeof addr === 'object' && addr ? addr.port : requestedPort;
  if (req.url === '/json/version') {
    servedFirst = true;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      Browser: 'Chrome/130.0.0.0',
      webSocketDebuggerUrl: \`ws://127.0.0.1:\${bound}/devtools/browser/\${browserId}\`,
    }));
    return;
  }
  if (req.url === '/json/list' || req.url === '/json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
    return;
  }
  res.writeHead(404);
  res.end();
});
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.method === 'Browser.close' && ${JSON.stringify(respondToClose)}) {
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
      setTimeout(() => process.exit(0), 20);
    }
  });
});
server.listen(requestedPort, '127.0.0.1', () => {
  const addr = server.address();
  const bound = typeof addr === 'object' && addr ? addr.port : requestedPort;
  if (requestedPort === 0 && userDataDir) {
    writeFileSync(join(userDataDir, 'DevToolsActivePort'), \`\${bound}\\n/devtools/browser/\${browserId}\\n\`, 'utf8');
  } else {
    process.stderr.write(\`DevTools listening on ws://127.0.0.1:\${bound}/devtools/browser/\${browserId}\\n\`);
  }
});
`,
    'utf8',
  );
  chmodSync(script, 0o755);
  return script;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isAlive(pid);
}

const SAVED_ENV_KEYS = [
  'MONOMIND_ORG_NAME',
  'MONOMIND_ORG_RUN',
  'MONOMIND_ORG_ROLE',
  'MONOMIND_ORG_ROOT',
  'MONOMIND_ORG_BROWSER_LEASES_DIR',
] as const;

afterEach(async () => {
  for (const k of SAVED_ENV_KEYS) delete process.env[k];
  for (const pid of extraPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
});

afterAll(() => {
  for (const dir of fixtureDirs.splice(0)) {
    try {
      const pids = execFileSync('pgrep', ['-f', dir], { encoding: 'utf8' })
        .trim()
        .split('\n')
        .filter(Boolean);
      for (const pid of pids) {
        try {
          process.kill(Number(pid), 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* pgrep exits 1 when none match */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('monobrowse launch flags and org browser ownership leases', () => {
  it('passes --disable-component-extensions-with-background-pages on every launch', async () => {
    const dir = makeDir('mb-flag-');
    const argvOut = join(dir, 'argv.json');
    const profile = makeOwnedProfile();
    const exe = makeFakeChrome(dir, { argvOut });

    const port = await launchBrowser({
      port: 0,
      userDataDir: profile,
      ownsUserDataDir: true,
      executablePath: exe,
    });
    const pid = getLaunchedPid(port);
    if (pid) extraPids.push(pid);

    const args = JSON.parse(readFileSync(argvOut, 'utf8')) as string[];
    expect(args).toContain('--disable-extensions');
    expect(args).toContain('--disable-component-extensions-with-background-pages');
  });

  it('records ownership when launched inside an org run and closes only that org run browser on stop', async () => {
    const dir = makeDir('mb-org-lease-');
    const leasesDir = join(dir, 'leases');
    const exeA = makeFakeChrome(dir, { browserId: 'aaaaaaaa-0000-0000-0000-000000000001' });
    const dirB = makeDir('mb-org-lease-b-');
    const exeB = makeFakeChrome(dirB, { browserId: 'bbbbbbbb-0000-0000-0000-000000000002' });

    process.env.MONOMIND_ORG_NAME = 'alpha';
    process.env.MONOMIND_ORG_RUN = 'run-1';
    process.env.MONOMIND_ORG_ROLE = 'qa';
    process.env.MONOMIND_ORG_BROWSER_LEASES_DIR = leasesDir;
    const profileA = makeOwnedProfile();
    const portA = await launchBrowser({
      port: 0,
      userDataDir: profileA,
      ownsUserDataDir: true,
      executablePath: exeA,
    });
    const pidA = getLaunchedPid(portA)!;
    extraPids.push(pidA);

    process.env.MONOMIND_ORG_NAME = 'beta';
    process.env.MONOMIND_ORG_RUN = 'run-2';
    const profileB = makeOwnedProfile();
    const portB = await launchBrowser({
      port: 0,
      userDataDir: profileB,
      ownsUserDataDir: true,
      executablePath: exeB,
    });
    const pidB = getLaunchedPid(portB)!;
    extraPids.push(pidB);

    expect(readdirSync(leasesDir).length).toBe(2);

    const res = await closeOrgBrowsers({
      leasesDir,
      orgName: 'alpha',
      runId: 'run-1',
    });

    expect(res.closed).toBe(1);
    expect(await waitDead(pidA)).toBe(true);
    expect(isAlive(pidB)).toBe(true);
    expect(readdirSync(leasesDir).length).toBe(1);
  });

  it('closes a hung org-owned browser via verified pid+pidStart+userDataDir fallback', async () => {
    const dir = makeDir('mb-org-hung-');
    const leasesDir = join(dir, 'leases');
    const exe = makeFakeChrome(dir, {
      browserId: 'cccccccc-0000-0000-0000-000000000003',
      hangCdpAfterLaunch: true,
    });

    process.env.MONOMIND_ORG_NAME = 'hungorg';
    process.env.MONOMIND_ORG_RUN = 'run-hung';
    process.env.MONOMIND_ORG_BROWSER_LEASES_DIR = leasesDir;
    const profile = makeOwnedProfile();
    const port = await launchBrowser({
      port: 0,
      userDataDir: profile,
      ownsUserDataDir: true,
      executablePath: exe,
    });
    const pid = getLaunchedPid(port)!;
    extraPids.push(pid);

    const res = await closeOrgBrowsers({
      leasesDir,
      orgName: 'hungorg',
      runId: 'run-hung',
      cdpTimeoutMs: 250,
    });

    expect(res.closed).toBe(1);
    expect(await waitDead(pid)).toBe(true);
    expect(readdirSync(leasesDir)).toEqual([]);
  });

  it('never touches a user browser when launchBrowser attaches or when a forged lease names a non-owned profile', async () => {
    const dir = makeDir('mb-user-safe-');
    const leasesDir = join(dir, 'leases');
    mkdirSync(leasesDir, { recursive: true });

    // Launch a real fake "user browser" using a non-monobrowse user profile dir.
    const userProfile = join(dir, 'my-real-chrome-profile');
    mkdirSync(userProfile, { recursive: true });
    const userBrowserId = 'dddddddd-0000-0000-0000-000000000004';
    const userExe = makeFakeChrome(dir, { browserId: userBrowserId });
    const userPort = await launchBrowser({
      port: 0,
      userDataDir: userProfile,
      executablePath: userExe,
    });
    const userPid = getLaunchedPid(userPort)!;
    extraPids.push(userPid);

    // 1) Attaching inside an org run must NOT record an ownership lease.
    process.env.MONOMIND_ORG_NAME = 'attachorg';
    process.env.MONOMIND_ORG_RUN = 'run-attach';
    process.env.MONOMIND_ORG_BROWSER_LEASES_DIR = leasesDir;
    const attachedPort = await launchBrowser({ port: userPort, strictPort: true });
    expect(attachedPort).toBe(userPort);
    expect(readdirSync(leasesDir)).toEqual([]);

    // 2) Forged lease naming the user's browser with its REAL port, browserId,
    // pid, pidStart, and non-owned userDataDir: must NOT close over CDP or signal!
    writeFileSync(
      join(leasesDir, 'attachorg__run-attach__forged.json'),
      JSON.stringify({
        v: 1,
        org: 'attachorg',
        run: 'run-attach',
        port: userPort,
        pid: userPid,
        pidStart: processStartId(userPid),
        browserId: userBrowserId,
        userDataDir: userProfile,
        ownsUserDataDir: true,
        launchedAt: Date.now(),
      }),
    );

    const res = await closeOrgBrowsers({
      leasesDir,
      orgName: 'attachorg',
      runId: 'run-attach',
    });
    expect(res.closed).toBe(0);
    expect(res.skipped).toBe(1);
    expect(isAlive(userPid)).toBe(true);
  });

  it('rejects a forged lease whose owned userDataDir is only a prefix of the live browser profile arg', async () => {
    const dir = makeDir('mb-prefix-');
    const leasesDir = join(dir, 'leases');
    mkdirSync(leasesDir, { recursive: true });

    // Create a genuine monobrowse-named dir `owned`, and launch a browser using
    // a DIFFERENT profile `<owned>-other` (so `owned` is a strict prefix!).
    const owned = makeOwnedProfile();
    const extendedProfile = `${owned}-other`;
    mkdirSync(extendedProfile, { recursive: true });
    fixtureDirs.push(extendedProfile);

    const prefixBrowserId = 'eeeeeeee-0000-0000-0000-000000000005';
    const exe = makeFakeChrome(dir, { browserId: prefixBrowserId });
    const port = await launchBrowser({
      port: 0,
      userDataDir: extendedProfile,
      executablePath: exe,
    });
    const pid = getLaunchedPid(port)!;
    extraPids.push(pid);

    // Forged lease names `owned` (which passes isOwnedProfileDir!) alongside
    // the browser's real port, browserId, pid, and pidStart.
    writeFileSync(
      join(leasesDir, 'prefixorg__run-1__forged.json'),
      JSON.stringify({
        v: 1,
        org: 'prefixorg',
        run: 'run-1',
        port,
        pid,
        pidStart: processStartId(pid),
        browserId: prefixBrowserId,
        userDataDir: owned,
        ownsUserDataDir: true,
        launchedAt: Date.now(),
      }),
    );

    const res = await closeOrgBrowsers({
      leasesDir,
      orgName: 'prefixorg',
      runId: 'run-1',
    });

    expect(res.closed).toBe(0);
    expect(res.skipped).toBe(1);
    expect(isAlive(pid)).toBe(true);
  });

  it('refuses to kill a live process on PID reuse and rejects symlinked or out-of-range leases', async () => {
    const dir = makeDir('mb-pid-reuse-');
    const leasesDir = join(dir, 'leases');
    mkdirSync(leasesDir, { recursive: true });

    const innocent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    const innocentPid = innocent.pid!;
    extraPids.push(innocentPid);
    const owned = makeOwnedProfile();

    // Reused PID (mismatched pidStart)
    writeFileSync(
      join(leasesDir, 'reuseorg__run-1__55555.json'),
      JSON.stringify({
        v: 1,
        org: 'reuseorg',
        run: 'run-1',
        port: 55555,
        pid: innocentPid,
        pidStart: 'ps:Thu Jan  1 00:00:00 1970',
        browserId: 'dead-browser-id',
        userDataDir: owned,
        ownsUserDataDir: false,
        launchedAt: Date.now(),
      }),
    );

    // Out-of-range port (80) and pid (1)
    writeFileSync(
      join(leasesDir, 'reuseorg__run-1__badport.json'),
      JSON.stringify({
        v: 1,
        org: 'reuseorg',
        run: 'run-1',
        port: 80,
        pid: innocentPid,
        pidStart: processStartId(innocentPid),
        userDataDir: owned,
        ownsUserDataDir: false,
        launchedAt: Date.now(),
      }),
    );
    writeFileSync(
      join(leasesDir, 'reuseorg__run-1__badpid.json'),
      JSON.stringify({
        v: 1,
        org: 'reuseorg',
        run: 'run-1',
        port: 55556,
        pid: 1,
        pidStart: 'ps:Thu Jan  1 00:00:00 1970',
        userDataDir: owned,
        ownsUserDataDir: false,
        launchedAt: Date.now(),
      }),
    );

    // Symlinked lease file pointing outside leasesDir
    const outside = join(dir, 'outside-secret.json');
    writeFileSync(outside, JSON.stringify({ keep: true }), 'utf8');
    symlinkSync(outside, join(leasesDir, 'reuseorg__run-1__symlink.json'));

    const res = await closeOrgBrowsers({
      leasesDir,
      orgName: 'reuseorg',
      runId: 'run-1',
      cdpTimeoutMs: 250,
    });

    expect(res.closed).toBe(0);
    expect(res.skipped).toBeGreaterThanOrEqual(1);
    expect(isAlive(innocentPid)).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });
});
