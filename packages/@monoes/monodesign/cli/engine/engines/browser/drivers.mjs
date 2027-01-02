//
// Browser driver seam for URL detection.
//
// The detection engine (detect-url.mjs) and the visual-contrast fallback
// (engines/visual/screenshot-contrast.mjs) only need a tiny, puppeteer-shaped
// page surface:
//
//   browser: { driverName, newPage(): Promise<page>, close(): Promise<void> }
//   page:    {
//     setViewport({ width, height })
//     goto(url, { waitUntil, timeout })
//     evaluate(fnOrExpressionString, ...serializableArgs) -> serializable value
//     screenshot({ encoding: 'base64', clip?, captureBeyondViewport? }) -> base64 string
//     close()
//   }
//
// Two drivers implement it:
//   - monobrowse (preferred): @monoes/monobrowse, the monorepo's native CDP
//     client. Drives a locally installed Chrome/Edge/Chromium — no bundled
//     Chromium download needed. Supports the full surface including clip
//     screenshots (Page.captureScreenshot) and evaluate roundtrips
//     (Runtime.evaluate), so the visual-contrast pixel fallback runs under it.
//   - puppeteer (fallback): the original optionalDependency path, kept for
//     environments that have puppeteer + its downloaded Chrome but no system
//     browser. A raw puppeteer Page already satisfies the page surface, so the
//     puppeteer driver returns real puppeteer pages untouched.
//
// Selection: MONODESIGN_BROWSER_DRIVER=monobrowse|puppeteer forces one;
// otherwise monobrowse is tried first and puppeteer is the fallback.

import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DRIVER_ENV = 'MONODESIGN_BROWSER_DRIVER';
// Windows CI teardown is the slow case: Chrome acknowledges Browser.close long
// before the process exits and hands the socket back, and closeBrowser()'s
// force-kill safety net is itself a deferred 1s timer. 5s is comfortable
// locally but cuts into a loaded runner's teardown, so give CI more runway —
// same reasoning as launchTimeoutMs below.
const CDP_PORT_RELEASE_TIMEOUT_MS = process.env.CI ? 15_000 : 5_000;
const CDP_PORT_RELEASE_POLL_MS = 25;
const PROFILE_CLEANUP_RETRY_MS = 2_000;

function serializeEvalArg(arg) {
  const json = JSON.stringify(arg);
  return json === undefined ? 'undefined' : json;
}

function mapWaitUntil(waitUntil) {
  if (waitUntil === 'domcontentloaded') return 'domcontentloaded';
  if (waitUntil === 'networkidle0' || waitUntil === 'networkidle2' || waitUntil === 'networkidle') return 'networkidle';
  return 'load';
}

// This timer is deliberately NOT unref'd. Both call sites race it against CDP
// I/O that can die silently: goto() awaits a promise settled only by a
// Page.loadEventFired/domContentEventFired event, and close() races
// Browser.close — the very command that tears the websocket down. An unref'd
// timer never fires once nothing else pins the event loop, and a launched
// Chrome is detached and unref'd, so that websocket is the only ref'd handle
// here — exactly the one that goes away. Node would then consider the loop
// drained and exit 0 with the race still pending, instead of surfacing the
// timeout. The .finally() below clears it either way, so keeping it ref'd
// only ever costs a caller `ms`, never a hang. (Same rule as monobrowse's
// waitForProcessExit, #314.)
function withTimeout(promise, ms, label) {
  let handle;
  const timeout = new Promise((_, reject) => {
    handle = setTimeout(() => reject(new Error(`Timeout waiting for ${label} after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(handle));
}

// "Released" has to mean BINDABLE, not merely unreachable. A connect probe
// stops succeeding as soon as Chrome's listener socket closes, which happens
// early in its shutdown — while the process is still alive holding both the
// port and the --user-data-dir singleton lock for this port. On Windows that
// gap is wide and the socket stays unbindable across it (node does not set
// SO_REUSEADDR there), so close() reported success and the next launch on the
// same forced port sat until its timeout: "Chrome failed to start on port N
// within 30000ms". Binding is the question the next launch actually asks, so
// ask it directly. A listener that never accepted a connection leaves no
// TIME_WAIT behind, so probing this way does not itself hold the port.
function isPortBindable(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function removeProfileDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* reclaimed by the OS's temp cleanup instead */
  }
}

async function waitForCdpPortRelease(port) {
  const deadline = Date.now() + CDP_PORT_RELEASE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await isPortBindable(port)) return;
    await new Promise(resolve => setTimeout(resolve, CDP_PORT_RELEASE_POLL_MS));
  }
  throw new Error(`Chrome did not release CDP port ${port} within ${CDP_PORT_RELEASE_TIMEOUT_MS}ms`);
}

// ---------------------------------------------------------------------------
// monobrowse driver
// ---------------------------------------------------------------------------

function createMonobrowsePage(mb, client, sessionId, targetId, port) {
  return {
    async setViewport({ width, height }) {
      await mb.setViewport(client, sessionId, width, height);
    },
    async goto(url, { waitUntil = 'load', timeout = 30000 } = {}) {
      const condition = mapWaitUntil(waitUntil);
      if (condition === 'networkidle') {
        const nav = await client.send('Page.navigate', { url }, sessionId);
        if (nav?.errorText) throw new Error(`Navigation to ${url} failed: ${nav.errorText}`);
        await mb.waitForLoad(client, sessionId, 'networkidle', timeout);
        return;
      }
      // Register the lifecycle listener BEFORE navigating so a fast page load
      // cannot slip past it (waitForLoad's readyState pre-check would otherwise
      // race against the previous document's readyState).
      const event = condition === 'load' ? 'Page.loadEventFired' : 'Page.domContentEventFired';
      const [eventPromise, cancel] = client.onceWithOff(event, sessionId);
      try {
        const nav = await client.send('Page.navigate', { url }, sessionId);
        if (nav?.errorText) throw new Error(`Navigation to ${url} failed: ${nav.errorText}`);
        await withTimeout(eventPromise, timeout, condition);
      } finally {
        cancel();
      }
    },
    async evaluate(fnOrExpression, ...args) {
      const expression = typeof fnOrExpression === 'function'
        ? `(${String(fnOrExpression)})(${args.map(serializeEvalArg).join(', ')})`
        : String(fnOrExpression);
      const result = await client.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      }, sessionId);
      if (result?.exceptionDetails) {
        const details = result.exceptionDetails;
        throw new Error(details.exception?.description || details.exception?.value || details.text || 'Evaluation failed');
      }
      return result?.result?.value;
    },
    // Always returns a base64 string (the only mode the engine uses).
    async screenshot({ clip } = {}) {
      const params = { format: 'png' };
      if (clip) {
        params.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 };
        params.captureBeyondViewport = true;
      }
      const result = await client.send('Page.captureScreenshot', params, sessionId);
      return result?.data;
    },
    async close() {
      // HTTP endpoint works regardless of which domains the ws connection has.
      try {
        await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`);
      } catch {
        // Tab may already be gone; browser close cleans up anything left.
      }
      client.close();
    },
  };
}

// monobrowse's "the CDP endpoint never opened in time" errors: port 0 waits for
// DevToolsActivePort, a forced port for the listener itself. Other launch
// failures (no Chrome, spawn refused, Chrome exited, port squatted) would only
// fail the same way again.
const CDP_PORT_TIMEOUT_RE = /did not report a CDP port in .* within \d+ms|failed to start on port \d+ within \d+ms/;

// Chrome's first launch on a cold Windows CI runner can take longer than the
// whole launch timeout to open its CDP port (#583), while every launch after it
// in the same job is quick. So a timeout gets one more attempt. monobrowse has
// already killed the timed-out Chrome; its profile dir is dropped and the retry
// gets a new one, because a leftover Chrome process could still hold the old
// dir's singleton lock and the retry would hand off to it and exit.
async function launchWithColdStartRetry(launch, config) {
  for (let attempt = 1; ; attempt++) {
    const userDataDir = mkdtempSync(join(tmpdir(), 'monodesign-cdp-'));
    try {
      const port = await launch({ ...config, userDataDir });
      return { port, userDataDir };
    } catch (error) {
      removeProfileDir(userDataDir);
      if (attempt >= 2 || !CDP_PORT_TIMEOUT_RE.test(error?.message ?? '')) throw error;
    }
  }
}

const activeLaunchedBrowsers = new Set();
let cleanupHandlersRegistered = false;

function killActiveDetectionBrowsers() {
  for (const entry of activeLaunchedBrowsers) {
    const pid = entry.mb?.getLaunchedPid?.(entry.port) ?? entry.pid;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          /* already gone or not a group leader */
        }
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    removeProfileDir(entry.userDataDir);
  }
  activeLaunchedBrowsers.clear();
  unregisterCleanupHandlers();
}

function handleTerminationSignal(signal) {
  killActiveDetectionBrowsers();
  // Preserve any caller-installed signal handler; only re-raise when we were
  // the sole listener so default signal termination semantics stay unchanged.
  if (process.listenerCount(signal) > 0) return;
  if (process.platform === 'win32') {
    process.exit(signal === 'SIGINT' ? 130 : 143);
  }
  try {
    process.kill(process.pid, signal);
  } catch {
    process.exit(signal === 'SIGINT' ? 130 : 143);
  }
}

const onSigint = () => handleTerminationSignal('SIGINT');
const onSigterm = () => handleTerminationSignal('SIGTERM');

function registerCleanupHandlers() {
  if (cleanupHandlersRegistered) return;
  cleanupHandlersRegistered = true;
  process.on('exit', killActiveDetectionBrowsers);
  process.prependListener('SIGINT', onSigint);
  process.prependListener('SIGTERM', onSigterm);
}

function unregisterCleanupHandlers() {
  if (!cleanupHandlersRegistered) return;
  cleanupHandlersRegistered = false;
  process.off('exit', killActiveDetectionBrowsers);
  process.off('SIGINT', onSigint);
  process.off('SIGTERM', onSigterm);
}

async function launchMonobrowseBrowser(options = {}) {
  const mb = options.monobrowse || await import('@monoes/monobrowse');
  const headless = options.headless ?? true;
  const launchArgs = options.launchArgs || (process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox'] : []);

  // We must never attach to a browser we did not launch: browser.close()
  // issues Browser.close. Picking a "free" port ourselves cannot guarantee
  // that — the port is only probed, and a concurrent launch (node --test runs
  // files in parallel) can pick the same one before either Chrome binds it.
  // The losing Chrome then listens on [::1] instead and its launcher attaches
  // to the winner's browser, which dies under it ("CDP connection closed")
  // when the winner closes. Port 0 has Chrome take a kernel-assigned port and
  // report it in its own profile dir, so the endpoint is always ours.
  const forcedPort = Number(process.env.MONODESIGN_MONOBROWSE_PORT);
  const port = Number.isInteger(forcedPort) && forcedPort > 0 ? forcedPort : 0;

  // CI runners (observed on the Windows GH Actions runner) are slower to get
  // Chrome's CDP port open than the 10s default — a batch of sequential
  // headless launches in the same job intermittently misses that window and
  // fails with "Chrome failed to start... within 10000ms" even though the
  // browser starts fine, just later. Give CI more runway; local dev keeps
  // the tighter default so a genuinely broken launch still fails fast.
  const launchTimeoutMs = options.launchTimeoutMs ?? (process.env.CI ? 30000 : undefined);
  // Throwaway profile per launch. monobrowse defaults --user-data-dir to
  // tmpdir()/monomind-browser-<port>, which is right for `monomind browse`
  // (a later process reattaches to the same session by port) but wrong here:
  // detection launches are stateless, and keying the profile on the port
  // means two launches on the SAME port share one profile. Chrome enforces
  // single-instance-per-profile, so the second launch rendezvouses with the
  // first instead of starting its own — it hands over its command line and
  // exits without ever opening a debugging port, which surfaces as "Chrome
  // failed to start on port N" after the full launch timeout. Windows is
  // where this bites: its singleton lock survives the previous Chrome being
  // force-killed, and outlives the port being released. A unique dir removes
  // the sharing entirely rather than racing the lock's cleanup.
  const { port: launchedPort, userDataDir } = await launchWithColdStartRetry(
    mb.launchBrowser,
    { port, headless, args: launchArgs, launchTimeoutMs },
  );
  const activeEntry = {
    port: launchedPort,
    pid: mb.getLaunchedPid?.(launchedPort),
    userDataDir,
    mb,
  };
  activeLaunchedBrowsers.add(activeEntry);
  registerCleanupHandlers();

  // Control connection (to the initial about:blank tab) — used for lifecycle
  // commands; detection pages get their own dedicated connections. If
  // connecting fails, close the detached browser immediately so it cannot leak.
  let control;
  try {
    control = await mb.connectToTarget(launchedPort);
  } catch (error) {
    activeLaunchedBrowsers.delete(activeEntry);
    if (activeLaunchedBrowsers.size === 0) unregisterCleanupHandlers();
    if (typeof mb.closeBrowser === 'function') {
      await mb.closeBrowser(null, launchedPort).catch(() => {});
    }
    removeProfileDir(userDataDir);
    throw error;
  }

  async function openPage() {
    const target = await mb.fetchNewTarget(launchedPort, 'about:blank');
    const wsUrl = target.webSocketDebuggerUrl || `ws://127.0.0.1:${launchedPort}/devtools/page/${target.id}`;
    const client = new mb.CdpClient();
    await client.connect(wsUrl);
    const { sessionId } = await client.send('Target.attachToTarget', { targetId: target.id, flatten: true });
    await Promise.all([
      client.send('Page.enable', {}, sessionId),
      client.send('Runtime.enable', {}, sessionId),
      client.send('Network.enable', {}, sessionId),
    ]);
    return createMonobrowsePage(mb, client, sessionId, target.id, launchedPort);
  }

  return {
    driverName: 'monobrowse',
    newPage: openPage,
    async close() {
      try {
        if (typeof mb.closeBrowser === 'function') {
          // Newer monobrowse: graceful Browser.close with PID-kill fallback.
          await mb.closeBrowser(control.client, launchedPort);
        } else {
          // Published 1.0.3 has no closeBrowser export — send the CDP
          // Browser.close command directly (best effort, short timeout).
          await withTimeout(control.client.send('Browser.close', {}), 3000, 'Browser.close').catch(() => {});
        }
        // Browser.close is acknowledged before Chrome has actually exited. A
        // following detection run on a forced port can otherwise attach to the
        // shutting-down process and fail creating its first target. Do not
        // expose close() as complete until that CDP listener is gone.
        await waitForCdpPortRelease(launchedPort);
      } finally {
        activeLaunchedBrowsers.delete(activeEntry);
        if (activeLaunchedBrowsers.size === 0) unregisterCleanupHandlers();
        control.client.close();
        // Best effort, twice: Chrome is still flushing profile data when the
        // port comes back, so an immediate delete gets a few files recreated
        // under it. The unref'd retry lands after that (same pattern as
        // monobrowse's own post-close force-kill net) and never holds the
        // process open. Whatever still survives is a few KB under tmpdir that
        // nothing reuses, so neither attempt may fail close().
        removeProfileDir(userDataDir);
        setTimeout(() => removeProfileDir(userDataDir), PROFILE_CLEANUP_RETRY_MS).unref?.();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// puppeteer driver (original behavior, kept as fallback)
// ---------------------------------------------------------------------------

function wrapPuppeteerBrowser(browser) {
  return {
    driverName: 'puppeteer',
    raw: browser,
    newPage: () => browser.newPage(),
    close: () => browser.close(),
  };
}

async function launchPuppeteerBrowser(options = {}) {
  let puppeteer;
  try {
    puppeteer = await import('puppeteer');
  } catch {
    throw new Error('puppeteer is required for URL scanning. Install: npm install puppeteer');
  }
  // CI runners (GitHub Actions Ubuntu) block unprivileged user namespaces, so
  // Chrome can't initialize its sandbox there. Disable the sandbox only when
  // running in CI; local users keep the default hardened launch.
  const launchArgs = options.launchArgs || (process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox'] : []);
  const browser = await puppeteer.default.launch({
    headless: options.headless ?? true,
    args: launchArgs,
  });
  return wrapPuppeteerBrowser(browser);
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

/** Accepts either a driver browser handle or a raw puppeteer Browser. */
function normalizeBrowserHandle(browser) {
  if (!browser) return null;
  if (browser.driverName && typeof browser.newPage === 'function') return browser;
  if (typeof browser.newPage === 'function') return wrapPuppeteerBrowser(browser);
  throw new Error('Unsupported browser handle passed to detectUrl (expected a driver handle or puppeteer Browser)');
}

async function launchDetectionBrowser(options = {}) {
  const forced = (process.env[DRIVER_ENV] || '').trim().toLowerCase();
  if (forced && forced !== 'monobrowse' && forced !== 'puppeteer') {
    throw new Error(`Invalid ${DRIVER_ENV}=${forced} (expected "monobrowse" or "puppeteer")`);
  }
  const order = forced ? [forced] : ['monobrowse', 'puppeteer'];
  const errors = [];
  for (const name of order) {
    try {
      return name === 'monobrowse'
        ? await launchMonobrowseBrowser(options)
        : await launchPuppeteerBrowser(options);
    } catch (error) {
      errors.push(`${name}: ${error?.message || error}`);
    }
  }
  throw new Error(
    'A browser is required for URL scanning and no driver could start one ' +
    `(${errors.join(' | ')}). ` +
    'Install Google Chrome/Chromium/Edge for the native @monoes/monobrowse driver, ' +
    'or puppeteer is required for URL scanning. Install: npm install puppeteer'
  );
}

export {
  launchDetectionBrowser,
  launchMonobrowseBrowser,
  launchPuppeteerBrowser,
  launchWithColdStartRetry,
  normalizeBrowserHandle,
  wrapPuppeteerBrowser,
};
