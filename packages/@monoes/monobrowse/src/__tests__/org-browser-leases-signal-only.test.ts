// packages/@monoes/monobrowse/src/__tests__/org-browser-leases-signal-only.test.ts
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { closeOrgBrowsers } from '../browser/browser.js';
import { processStartId } from '../browser/org-leases.js';
import { sessionProfileDirPath } from '../browser/profile-dir.js';

const dirs: string[] = [];
const pids: number[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeOwnedProfile(): string {
  const dir = sessionProfileDirPath(randomUUID().slice(0, 8));
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return dir;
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

afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already dead */
    }
  }
});

afterAll(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('org browser teardown never talks to a lease port', () => {
  it('never connects to lease.port even when pid+pidStart+userDataDir are verified, and kills only the verified pid', async () => {
    const dir = makeDir('mb-no-cdp-');
    const leasesDir = join(dir, 'leases');
    mkdirSync(leasesDir, { recursive: true });

    // Start an unrelated localhost HTTP server simulating a victim browser or local service.
    let victimRequests = 0;
    const victimServer = createServer((_req, res) => {
      victimRequests++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Browser: 'Chrome/130.0.0.0',
          webSocketDebuggerUrl: `ws://127.0.0.1:${(victimServer.address() as { port: number }).port}/devtools/browser/victim-id`,
        }),
      );
    });
    await new Promise<void>((resolve) => victimServer.listen(0, '127.0.0.1', () => resolve()));
    const victimPort = (victimServer.address() as { port: number }).port;

    try {
      // Spawn a dummy process carrying a genuine owned --user-data-dir arg so
      // both isOwnedProfileDir and verifyOwnedBrowserProcess succeed.
      const ownedProfile = makeOwnedProfile();
      const decoy = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)', '--', `--user-data-dir=${ownedProfile}`],
        { stdio: 'ignore', detached: true },
      );
      const decoyPid = decoy.pid!;
      pids.push(decoyPid);

      writeFileSync(
        join(leasesDir, 'forgedorg__run-1__victim.json'),
        JSON.stringify({
          v: 1,
          org: 'forgedorg',
          run: 'run-1',
          port: victimPort,
          pid: decoyPid,
          pidStart: processStartId(decoyPid),
          userDataDir: ownedProfile,
          ownsUserDataDir: true,
          launchedAt: Date.now(),
        }),
      );

      const res = await closeOrgBrowsers({
        leasesDir,
        orgName: 'forgedorg',
        runId: 'run-1',
      });

      expect(victimRequests).toBe(0);
      expect(res.closed).toBe(1);
      expect(await waitDead(decoyPid)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => victimServer.close(() => resolve()));
    }
  });

  it('escalates from SIGTERM to SIGKILL when a verified process ignores SIGTERM', async () => {
    const dir = makeDir('mb-sigkill-');
    const leasesDir = join(dir, 'leases');
    mkdirSync(leasesDir, { recursive: true });
    const ownedProfile = makeOwnedProfile();

    const stubborn = spawn(
      process.execPath,
      [
        '-e',
        'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);',
        '--',
        `--user-data-dir=${ownedProfile}`,
      ],
      { stdio: 'ignore', detached: true },
    );
    const stubbornPid = stubborn.pid!;
    pids.push(stubbornPid);
    // Give the child a moment to install its SIGTERM handler.
    await new Promise((r) => setTimeout(r, 150));

    writeFileSync(
      join(leasesDir, 'stubbornorg__run-2__55555.json'),
      JSON.stringify({
        v: 1,
        org: 'stubbornorg',
        run: 'run-2',
        port: 55555,
        pid: stubbornPid,
        pidStart: processStartId(stubbornPid),
        userDataDir: ownedProfile,
        ownsUserDataDir: true,
        launchedAt: Date.now(),
      }),
    );

    const res = await closeOrgBrowsers({
      leasesDir,
      orgName: 'stubbornorg',
      runId: 'run-2',
      sigtermGraceMs: 200,
    });

    expect(res.closed).toBe(1);
    expect(await waitDead(stubbornPid)).toBe(true);
  });
});
