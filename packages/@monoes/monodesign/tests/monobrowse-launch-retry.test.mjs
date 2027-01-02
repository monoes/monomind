// #583: Chrome's first launch on a cold Windows runner can miss the CDP-port
// deadline. launchWithColdStartRetry gives a timed-out launch one more try in a
// fresh profile dir. These tests drive it with a fake launcher, no Chrome.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  launchMonobrowseBrowser,
  launchWithColdStartRetry,
} from '../cli/engine/engines/browser/drivers.mjs';
import { detectUrl } from '../cli/engine/engines/browser/detect-url.mjs';

const DRIVERS_URL = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cli/engine/engines/browser/drivers.mjs'),
).href;

function fakeLauncher(outcomes) {
  const calls = [];
  const launch = async (config) => {
    calls.push({ ...config, dirExisted: fs.existsSync(config.userDataDir) });
    const outcome = outcomes[calls.length - 1];
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { launch, calls };
}

const portTimeout = () =>
  new Error('Chrome did not report a CDP port in C:\\Temp\\monodesign-cdp-x\\DevToolsActivePort within 30000ms');

describe('launchWithColdStartRetry', () => {
  it('retries a CDP-port timeout once in a fresh profile dir and drops the first dir', async () => {
    const { launch, calls } = fakeLauncher([portTimeout(), 45123]);
    const config = { port: 0, headless: true, args: [], launchTimeoutMs: 30000 };

    const result = await launchWithColdStartRetry(launch, config);

    assert.equal(calls.length, 2);
    assert.equal(result.port, 45123);
    assert.ok(calls.every((call) => call.dirExisted), 'each attempt gets an existing profile dir');
    assert.notEqual(calls[0].userDataDir, calls[1].userDataDir);
    assert.equal(fs.existsSync(calls[0].userDataDir), false, 'timed-out attempt profile dir removed');
    assert.equal(result.userDataDir, calls[1].userDataDir);
    assert.equal(fs.existsSync(result.userDataDir), true, 'winning profile dir kept for the browser');
    for (const call of calls) {
      assert.equal(call.port, 0);
      assert.equal(call.launchTimeoutMs, 30000);
    }
    fs.rmSync(result.userDataDir, { recursive: true, force: true });
  });

  it('retries a forced-port launch timeout too', async () => {
    const { launch, calls } = fakeLauncher([new Error('Chrome failed to start on port 9555 within 30000ms'), 9555]);
    const result = await launchWithColdStartRetry(launch, { port: 9555 });
    assert.equal(calls.length, 2);
    assert.equal(result.port, 9555);
    fs.rmSync(result.userDataDir, { recursive: true, force: true });
  });

  it('gives up after the second timeout and leaves no profile dir behind', async () => {
    const { launch, calls } = fakeLauncher([portTimeout(), portTimeout(), 1]);
    await assert.rejects(launchWithColdStartRetry(launch, { port: 0 }), /did not report a CDP port/);
    assert.equal(calls.length, 2);
    for (const call of calls) assert.equal(fs.existsSync(call.userDataDir), false);
  });

  it('does not retry other launch failures', async () => {
    const { launch, calls } = fakeLauncher([
      new Error('Chrome exited before the CDP endpoint opened on port 0 (code=1, signal=null)'),
      1,
    ]);
    await assert.rejects(launchWithColdStartRetry(launch, { port: 0 }), /exited before the CDP endpoint/);
    assert.equal(calls.length, 1);
    assert.equal(fs.existsSync(calls[0].userDataDir), false);
  });
});

describe('browser cleanup on mid-setup failure', () => {
  it('launchMonobrowseBrowser closes the browser and removes userDataDir if connectToTarget fails', async () => {
    const closed = [];
    let createdProfile = '';
    const fakeMb = {
      launchBrowser: async ({ userDataDir }) => {
        createdProfile = userDataDir;
        return 45222;
      },
      connectToTarget: async () => {
        throw new Error('target websocket failed');
      },
      closeBrowser: async (client, port) => {
        closed.push({ client, port });
      },
    };

    await assert.rejects(
      launchMonobrowseBrowser({ monobrowse: fakeMb }),
      /target websocket failed/,
    );
    assert.deepEqual(closed, [{ client: null, port: 45222 }]);
    assert.equal(fs.existsSync(createdProfile), false, 'profile dir should be cleaned up on connect failure');
  });

  it('detectUrl closes the browser it launched if browser.newPage() throws', async () => {
    let closed = 0;
    const fakeBrowser = {
      driverName: 'monobrowse',
      newPage: async () => {
        throw new Error('newPage boom');
      },
      close: async () => {
        closed++;
      },
    };

    await assert.rejects(
      detectUrl('http://127.0.0.1:1/', {
        launchBrowser: async () => fakeBrowser,
      }),
      /newPage boom/,
    );
    assert.equal(closed, 1, 'browser must be closed when newPage fails');
  });
});

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

async function runInterruptedScan(signal, { hostExitCode = null } = {}) {
  const script = `
    import { spawn } from 'node:child_process';
    import { launchMonobrowseBrowser } from ${JSON.stringify(DRIVERS_URL)};
    ${hostExitCode !== null ? `process.on(${JSON.stringify(signal)}, () => process.exit(${hostExitCode}));` : ''}
    let childPid;
    let profileDir;
    const fakeMb = {
      async launchBrowser({ userDataDir }) {
        profileDir = userDataDir;
        const child = spawn(
          process.execPath,
          ['-e', 'setInterval(() => {}, 1000)', '--', '--user-data-dir=' + userDataDir],
          { detached: true, stdio: 'ignore' },
        );
        child.unref();
        childPid = child.pid;
        return 45333;
      },
      getLaunchedPid() { return childPid; },
      async connectToTarget() {
        return { client: { close() {}, send: async () => ({}) } };
      },
      async closeBrowser() {},
    };
    await launchMonobrowseBrowser({ monobrowse: fakeMb });
    process.stdout.write(JSON.stringify({ childPid, profileDir }) + '\\n');
    setInterval(() => {}, 1000);
  `;

  const proc = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let info;
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for READY. stderr=${stderr}`)), 10_000);
    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const nl = stdout.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        info = JSON.parse(stdout.slice(0, nl));
        resolve();
      }
    });
    proc.once('exit', (code, sig) => {
      clearTimeout(timer);
      if (!info) reject(new Error(`Child exited early: code=${code} signal=${sig} stderr=${stderr}`));
    });
  });

  const exited = new Promise((resolve) => {
    proc.once('exit', (code, sig) => resolve({ code, signal: sig }));
  });
  proc.kill(signal);
  const exitResult = await exited;
  return { ...info, exitResult };
}

describe('browser cleanup on SIGINT/SIGTERM', { skip: process.platform === 'win32' }, () => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    it(`kills active detection browser on ${signal} while preserving default signal exit`, async () => {
      const { childPid, profileDir, exitResult } = await runInterruptedScan(signal);
      try {
        assert.equal(exitResult.code, null, 'default exit code must remain null');
        assert.equal(exitResult.signal, signal, `must still terminate by ${signal}`);
        assert.equal(await waitForPidDead(childPid), true, `launched browser ${childPid} must be killed`);
        assert.equal(fs.existsSync(profileDir), false, 'profile dir must be removed');
      } finally {
        try { process.kill(-childPid, 'SIGKILL'); } catch {}
        try { process.kill(childPid, 'SIGKILL'); } catch {}
        fs.rmSync(profileDir, { recursive: true, force: true });
      }
    });
  }

  it('kills active detection browser on SIGINT without overriding an existing host SIGINT handler', async () => {
    const { childPid, profileDir, exitResult } = await runInterruptedScan('SIGINT', { hostExitCode: 42 });
    try {
      assert.equal(exitResult.code, 42, 'host SIGINT handler exit code must be preserved');
      assert.equal(exitResult.signal, null);
      assert.equal(await waitForPidDead(childPid), true, `launched browser ${childPid} must be killed`);
      assert.equal(fs.existsSync(profileDir), false, 'profile dir must be removed');
    } finally {
      try { process.kill(-childPid, 'SIGKILL'); } catch {}
      try { process.kill(childPid, 'SIGKILL'); } catch {}
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  });
});
