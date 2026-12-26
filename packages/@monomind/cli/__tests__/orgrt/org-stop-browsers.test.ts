// packages/@monomind/cli/__tests__/orgrt/org-stop-browsers.test.ts
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLaunchedPid, launchBrowser } from '@monoes/monobrowse';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { OrgDaemon } from '../../src/orgrt/daemon.js';

const require = createRequire(import.meta.url);
const createdDirs: string[] = [];
const extraPids: number[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function makeFakeChrome(dir: string, browserId: string): string {
  const script = join(dir, 'fake-chrome.mjs');
  const wsPath = require.resolve('ws');
  writeFileSync(
    script,
    `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { WebSocketServer } = require(${JSON.stringify(wsPath)});
const parent = process.ppid;
setInterval(() => {
  try {
    if (process.ppid !== parent) process.exit(0);
    process.kill(parent, 0);
  } catch { process.exit(0); }
}, 1000).unref();
setTimeout(() => process.exit(0), 60000).unref();
const args = process.argv.slice(2);
const portArg = args.find((a) => a.startsWith('--remote-debugging-port='))?.split('=')[1] ?? '0';
const userDataDir = args.find((a) => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length) ?? '';
const requestedPort = Number(portArg);
const browserId = ${JSON.stringify(browserId)};
const server = createServer((req, res) => {
  const addr = server.address();
  const bound = typeof addr === 'object' && addr ? addr.port : requestedPort;
  if (req.url === '/json/version') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      Browser: 'Chrome/130.0.0.0',
      webSocketDebuggerUrl: \`ws://127.0.0.1:\${bound}/devtools/browser/\${browserId}\`,
    }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end('[]');
});
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.method === 'Browser.close') {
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

const echoQuery = ({ prompt }: any) =>
  (async function* () {
    for await (const m of prompt) {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'text', text: `echo: ${m.message.content}` }] },
      };
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } };
    }
  })();

afterEach(() => {
  for (const k of [
    'MONOMIND_ORG_NAME',
    'MONOMIND_ORG_RUN',
    'MONOMIND_ORG_ROLE',
    'MONOMIND_ORG_ROOT',
    'MONOMIND_ORG_BROWSER_LEASES_DIR',
  ]) {
    delete process.env[k];
  }
  for (const pid of extraPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
});

afterAll(() => {
  for (const dir of createdDirs.splice(0)) {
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
      /* none */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('org stop closes browsers launched by the org without touching user browsers', () => {
  it('closes org-owned monobrowse browsers on stopOrg and leaves user browsers running', async () => {
    const projectRoot = makeDir('org-stop-browsers-');
    mkdirSync(join(projectRoot, '.monomind', 'orgs'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.monomind', 'orgs', 'webqa.json'),
      JSON.stringify({
        name: 'webqa',
        goal: 'check web app',
        run_config: { idle_minutes: 0 },
        roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
      }),
    );

    // Unrelated user browser launched outside any org run.
    const userDir = makeDir('user-browser-');
    const userExe = makeFakeChrome(userDir, 'user-browser-uuid');
    const userProfile = join(userDir, 'user-profile');
    mkdirSync(userProfile, { recursive: true });
    const userPort = await launchBrowser({
      port: 0,
      userDataDir: userProfile,
      executablePath: userExe,
    });
    const userPid = getLaunchedPid(userPort)!;
    extraPids.push(userPid);

    // Start the org.
    const daemon = new OrgDaemon(projectRoot, {
      queryFn: echoQuery as any,
      forward: false,
      stopWaitMs: 200,
      crashBackoffsMs: [],
    });
    const running = await daemon.startOrg('webqa');

    // Simulate a role inside this org run launching a monobrowse browser
    // with an owned monobrowse temp profile (as `monomind browse open` does).
    const orgBrowserDir = makeDir('org-browser-');
    const orgExe = makeFakeChrome(orgBrowserDir, 'org-browser-uuid');
    const orgProfile = join(tmpdir(), `monomind-browse-${process.pid}-${randomUUID().slice(0, 8)}`);
    mkdirSync(orgProfile, { recursive: true });
    createdDirs.push(orgProfile);
    process.env.MONOMIND_ORG_NAME = 'webqa';
    process.env.MONOMIND_ORG_RUN = running.run;
    process.env.MONOMIND_ORG_ROLE = 'boss';
    process.env.MONOMIND_ORG_ROOT = projectRoot;
    const orgPort = await launchBrowser({
      port: 0,
      userDataDir: orgProfile,
      ownsUserDataDir: true,
      executablePath: orgExe,
    });
    const orgPid = getLaunchedPid(orgPort)!;
    extraPids.push(orgPid);
    delete process.env.MONOMIND_ORG_NAME;
    delete process.env.MONOMIND_ORG_RUN;
    delete process.env.MONOMIND_ORG_ROLE;
    delete process.env.MONOMIND_ORG_ROOT;

    expect(isAlive(orgPid)).toBe(true);
    expect(isAlive(userPid)).toBe(true);

    // Unrelated live process to confirm nothing kills by name/guess.
    const innocent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    extraPids.push(innocent.pid!);

    await daemon.stopOrg('webqa');

    expect(await waitDead(orgPid)).toBe(true);
    expect(isAlive(userPid)).toBe(true);
    expect(isAlive(innocent.pid!)).toBe(true);
    expect(running.busEvents().some((e) => e.reason === 'org-browsers-closed')).toBe(true);
  }, 15_000);
});
