/**
 * #318: two uncoordinated `browse open` invocations with no `--port` raced on
 * the shared default CDP port (9222) and the userDataDir derived from it —
 * one failed outright ("Chrome exited before the CDP endpoint opened on port
 * 9222"), or both attached to ONE Chrome and a single `browse close` killed
 * the other caller's browser too.
 *
 * This is a real-process test on purpose: the bug lives in the interaction
 * between two separate CLI processes and the session state they share on
 * disk, which no in-process unit test can reproduce. It spawns the built CLI
 * (dist/src/cli.js) against a file:// fixture page, so it is skipped when the
 * package has not been built or no Chrome/Chromium is installed.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { freemem, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CHROME_EXECUTABLES } from '../browser/types.js';
import { sweepTestBrowsers } from './setup/isolated-tmpdir.global.js';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', '..', 'dist', 'src', 'cli.js');

function chromeAvailable(): boolean {
  if (CHROME_EXECUTABLES.some((p) => existsSync(p))) return true;
  try {
    return (
      execFileSync('which', ['google-chrome', 'chromium-browser', 'chromium'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim().length > 0
    );
  } catch {
    return false;
  }
}

/**
 * #651: under host memory pressure the kernel/Chrome aborts a launching Chrome
 * (SIGABRT), which looks like a code failure. Real Chromes alive at once: the
 * named-session test holds three (ref, build, and the bare command's own); the
 * rest hold two. Each headless Chrome (browser + GPU/network/renderer
 * processes) needs on the order of 400 MiB, rounded up to 512 MiB with
 * headroom for the warm-up Chrome and the test runner itself.
 */
const MAX_CONCURRENT_CHROMES = 3;
const BYTES_PER_CHROME = 512 * 1024 * 1024;
const REQUIRED_AVAILABLE_BYTES = MAX_CONCURRENT_CHROMES * BYTES_PER_CHROME;

/** Bytes the kernel reports as available without swapping (MemAvailable). */
function availableMemoryBytes(): number {
  try {
    const m = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Number(m[1]) * 1024;
  } catch {
    // not Linux: fall through to os.freemem()
  }
  return freemem();
}

const availableBytes = availableMemoryBytes();
const enoughMemory = availableBytes >= REQUIRED_AVAILABLE_BYTES;
const runnable = existsSync(CLI) && chromeAvailable() && enoughMemory;

if (existsSync(CLI) && !enoughMemory) {
  const mib = (n: number) => Math.round(n / 1024 / 1024);
  console.warn(
    `SKIP browse-concurrency: ${mib(availableBytes)} MiB available, ` +
      `${mib(REQUIRED_AVAILABLE_BYTES)} MiB needed for ${MAX_CONCURRENT_CHROMES} concurrent Chromes (#651)`,
  );
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string, profileRoot: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      // Per-trial TMPDIR: every browser profile this invocation creates lands
      // under it, so the sweep in afterEach can identify (and only kill) the
      // Chrome processes this test started.
      env: { ...process.env, TMPDIR: profileRoot, CI: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** The CDP port `open` reports for the session it started. */
function reportedPort(run: Run): number | null {
  const m = /\[port (\d+)\]/.exec(run.stdout);
  return m ? Number(m[1]) : null;
}

async function cdpAlive(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    // Kill anything still running out of this trial's profile root before the
    // directory goes away — a leaked Chrome/Edge would otherwise outlive the run.
    sweepTestBrowsers(dir);
    // A killed Chrome keeps writing out its profile for a moment; retry the
    // removal instead of failing the test on ENOTEMPTY.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

/**
 * Start Chrome once, outside any trial, and let it finish. A runner's first
 * Chrome start pays for paging the binary and its libraries in and building
 * the font cache; two of them at once in trial 1 took longer than `open`'s
 * 10 s CDP wait on CI, while every later trial passed. `--dump-dom` exits on
 * its own once the page loads, so this has no timeout of `open`'s to beat.
 */
async function warmUpChrome(): Promise<void> {
  let found: string;
  try {
    found = execFileSync('which', ['google-chrome', 'chromium-browser', 'chromium'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (err) {
    // `which` exits non-zero when any one name is missing; the rest still print.
    found = String((err as { stdout?: string }).stdout ?? '');
  }
  const chrome = CHROME_EXECUTABLES.find((p) => existsSync(p)) ?? found.split('\n')[0];
  if (!chrome) return;
  const profile = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'monobrowse-warmup-'));
  try {
    await new Promise<void>((resolve) => {
      execFile(
        chrome,
        [
          '--headless=new',
          `--user-data-dir=${profile}`,
          '--no-first-run',
          ...(process.env.CI ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
          '--dump-dom',
          'about:blank',
        ],
        { timeout: 60_000, killSignal: 'SIGKILL' },
        () => resolve(),
      );
    });
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

describe.skipIf(!runnable)('#318 concurrent browse sessions (real processes)', () => {
  beforeAll(warmUpChrome, 90_000);

  for (const trial of [1, 2, 3, 4, 5]) {
    it(`trial ${trial}: two bare \`open\` calls each get their own browser, and each close kills only its own`, async () => {
      const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'monobrowse-318-'));
      dirs.push(root);
      const page = join(root, 'fixture.html');
      await writeFile(page, '<!doctype html><title>Fixture</title><h1>hello</h1>');
      const url = `file://${page}`;

      // The reported race: two uncoordinated invocations, same cwd, no --port.
      const [a, b] = await Promise.all([
        runCli(['open', url], root, root),
        runCli(['open', url], root, root),
      ]);

      expect(a.code, `open A failed: ${a.stdout}${a.stderr}`).toBe(0);
      expect(b.code, `open B failed: ${b.stdout}${b.stderr}`).toBe(0);

      const portA = reportedPort(a);
      const portB = reportedPort(b);
      expect(portA, `open A did not report a session port: ${a.stdout}`).not.toBeNull();
      expect(portB, `open B did not report a session port: ${b.stdout}`).not.toBeNull();
      expect(portA).not.toBe(portB);

      expect(await cdpAlive(portA!)).toBe(true);
      expect(await cdpAlive(portB!)).toBe(true);

      // Closing A must leave B's browser running.
      const closeA = await runCli(['close', '--port', String(portA)], root, root);
      expect(closeA.code, `close A failed: ${closeA.stdout}${closeA.stderr}`).toBe(0);
      expect(await cdpAlive(portA!)).toBe(false);
      expect(await cdpAlive(portB!)).toBe(true);

      const closeB = await runCli(['close', '--port', String(portB)], root, root);
      expect(closeB.code, `close B failed: ${closeB.stdout}${closeB.stderr}`).toBe(0);
      expect(await cdpAlive(portB!)).toBe(false);
    }, 90_000);
  }
});

/**
 * Upgrading monobrowse while a session was open used to strand its Chrome:
 * the handle lived in `active-port.json`, which the per-port store replaced.
 * The new CLI adopts that record instead — the same real-process shape as
 * above, since the whole point is what a *later* process can still do.
 */
describe.skipIf(!runnable)('#318 adoption of a pre-#318 session (real processes)', () => {
  /** Open a session, then rewrite its state as a pre-#318 install left it. */
  async function openThenDowngradeState(root: string, url: string): Promise<number> {
    const opened = await runCli(['open', url], root, root);
    expect(opened.code, `open failed: ${opened.stdout}${opened.stderr}`).toBe(0);
    const port = reportedPort(opened);
    expect(port).not.toBeNull();

    const stateDir = join(root, '.monomind', 'monobrowse');
    const record = await readFile(join(stateDir, 'sessions', `${port}.json`), 'utf8');
    await writeFile(join(stateDir, 'active-port.json'), record);
    await rm(join(stateDir, 'sessions'), { recursive: true, force: true });
    return port!;
  }

  it('a later command adopts the legacy session, and close then kills that browser', async () => {
    const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'monobrowse-318-legacy-'));
    dirs.push(root);
    const page = join(root, 'fixture.html');
    await writeFile(page, '<!doctype html><title>Fixture</title><h1>hello</h1>');
    const port = await openThenDowngradeState(root, `file://${page}`);

    // A later, separate process with no --port finds it.
    const title = await runCli(['get', 'title'], root, root);
    expect(title.code, `get title failed: ${title.stdout}${title.stderr}`).toBe(0);
    expect(title.stdout).toContain('Fixture');

    // Adopted: it is an ordinary per-port record now, and the old file is gone.
    const stateDir = join(root, '.monomind', 'monobrowse');
    expect(existsSync(join(stateDir, 'sessions', `${port}.json`))).toBe(true);
    expect(existsSync(join(stateDir, 'active-port.json'))).toBe(false);

    // And `--port` works on it exactly like a native session.
    const closed = await runCli(['close', '--port', String(port)], root, root);
    expect(closed.code, `close failed: ${closed.stdout}${closed.stderr}`).toBe(0);
    expect(await cdpAlive(port)).toBe(false);
  }, 90_000);

  it('a legacy record whose browser is gone is cleaned up, and the command still works', async () => {
    const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'monobrowse-318-legacy-'));
    dirs.push(root);
    const stateDir = join(root, '.monomind', 'monobrowse');
    await mkdir(stateDir, { recursive: true });
    // A port nothing is listening on — the state an upgrade finds after the
    // old browser died (or was killed) with its record left behind.
    await writeFile(
      join(stateDir, 'active-port.json'),
      JSON.stringify({ port: 23499, launched: true, pid: 999999, savedAt: Date.now() }),
    );

    const closed = await runCli(['close'], root, root);
    expect(closed.code, `close failed: ${closed.stdout}${closed.stderr}`).toBe(0);
    expect(closed.stdout).toContain('No active browser session');
    expect(existsSync(join(stateDir, 'active-port.json'))).toBe(false);
  }, 60_000);

  it('adoption does not change bare `open`: it still starts a browser of its own', async () => {
    const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'monobrowse-318-legacy-'));
    dirs.push(root);
    const page = join(root, 'fixture.html');
    await writeFile(page, '<!doctype html><title>Fixture</title><h1>hello</h1>');
    const url = `file://${page}`;
    const legacyPort = await openThenDowngradeState(root, url);

    const fresh = await runCli(['open', url], root, root);
    expect(fresh.code, `open failed: ${fresh.stdout}${fresh.stderr}`).toBe(0);
    const freshPort = reportedPort(fresh);
    expect(freshPort).not.toBe(legacyPort);
    // Neither joined nor disturbed: both browsers are up, and the legacy
    // record is still waiting to be adopted by whoever needs it.
    expect(await cdpAlive(legacyPort)).toBe(true);
    expect(await cdpAlive(freshPort!)).toBe(true);
    expect(existsSync(join(root, '.monomind', 'monobrowse', 'active-port.json'))).toBe(true);

    // Closing the new session leaves the legacy browser alone; a second
    // close then adopts and ends it.
    const closeFresh = await runCli(['close', '--port', String(freshPort)], root, root);
    expect(closeFresh.code).toBe(0);
    expect(await cdpAlive(legacyPort)).toBe(true);

    const closeLegacy = await runCli(['close'], root, root);
    expect(closeLegacy.code, `close failed: ${closeLegacy.stdout}${closeLegacy.stderr}`).toBe(0);
    expect(await cdpAlive(legacyPort)).toBe(false);
  }, 90_000);
});

/**
 * `--session <name>` is documented (browse-qa, browse-electron skills) as a
 * way to drive several browsers side by side. It used to be a no-op outside
 * `open`, where it only restored saved state and failed when none existed —
 * AFTER launching a browser — so every later command silently acted on
 * whichever session was newest. Real processes, because the bug is in what a
 * later, separate CLI invocation resolves.
 */
describe.skipIf(!runnable)('--session named sessions (real processes)', () => {
  beforeAll(warmUpChrome, 90_000);

  it('two named sessions stay apart, a bare command never lands on them, and an unknown name fails', async () => {
    const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'monobrowse-named-'));
    dirs.push(root);
    const pageA = join(root, 'a.html');
    const pageB = join(root, 'b.html');
    await writeFile(pageA, '<!doctype html><title>Page A</title><h1>a</h1>');
    await writeFile(pageB, '<!doctype html><title>Page B</title><h1>b</h1>');

    const openA = await runCli(['open', `file://${pageA}`, '--session', 'ref'], root, root);
    expect(openA.code, `open ref failed: ${openA.stdout}${openA.stderr}`).toBe(0);
    const openB = await runCli(['open', `file://${pageB}`, '--session', 'build'], root, root);
    expect(openB.code, `open build failed: ${openB.stdout}${openB.stderr}`).toBe(0);
    const portA = reportedPort(openA);
    const portB = reportedPort(openB);
    expect(portA).not.toBeNull();
    expect(portA).not.toBe(portB);

    // 'build' is the newest session, yet --session ref reaches 'ref'.
    const titleA = await runCli(['get', 'title', '--session', 'ref'], root, root);
    expect(titleA.code, `get title ref failed: ${titleA.stdout}${titleA.stderr}`).toBe(0);
    expect(titleA.stdout).toContain('Page A');
    const titleB = await runCli(['get', 'title', '--session', 'build'], root, root);
    expect(titleB.stdout).toContain('Page B');

    // Re-opening a name navigates that session's own browser.
    const reopen = await runCli(['open', `file://${pageB}`, '--session', 'ref'], root, root);
    expect(reopen.code, `re-open ref failed: ${reopen.stdout}${reopen.stderr}`).toBe(0);
    expect(reportedPort(reopen)).toBe(portA);

    // An unknown name is an error, not a silent fallback to the newest session.
    const unknown = await runCli(['get', 'title', '--session', 'nope'], root, root);
    expect(unknown.code).not.toBe(0);
    expect(`${unknown.stdout}${unknown.stderr}`).toMatch(/No live browse session named "nope"/);

    // A bare command starts its own browser instead of joining a named one.
    const bare = await runCli(['get', 'title'], root, root);
    expect(bare.code, `bare get title failed: ${bare.stdout}${bare.stderr}`).toBe(0);
    expect(bare.stdout).not.toContain('Page');

    // close --session ends exactly that session.
    const closeA = await runCli(['close', '--session', 'ref'], root, root);
    expect(closeA.code, `close ref failed: ${closeA.stdout}${closeA.stderr}`).toBe(0);
    expect(await cdpAlive(portA!)).toBe(false);
    expect(await cdpAlive(portB!)).toBe(true);
    await runCli(['close', '--session', 'build'], root, root);
    expect(await cdpAlive(portB!)).toBe(false);
    await runCli(['close'], root, root);
  }, 120_000);
});
