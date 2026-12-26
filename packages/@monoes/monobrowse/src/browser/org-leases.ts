// packages/@monoes/monobrowse/src/browser/org-leases.ts
// Ownership leases for browsers launched inside a monomind org run.
// Proves ownership by recorded (org, run, port, pid, pidStart, browserId,
// userDataDir) so org stop closes only browsers the org itself launched and
// never signals a user's browser or a kernel-reused PID.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { browserIdOf, fetchBrowserWebSocketUrl } from './browser-discovery.js';
import { CdpClient } from './cdp.js';
import { isPidAlive, removeOwnedProfileDir } from './profile-dir.js';

const DEFAULT_CDP_TIMEOUT_MS = 2500;
const EXIT_GRACE_MS = 3000;
const SIGTERM_GRACE_MS = 500;
const POLL_MS = 50;

export interface OrgBrowserLease {
  v: 1;
  org: string;
  run: string;
  role?: string;
  port: number;
  pid: number;
  /** Kernel start identity of `pid` at launch time; verified before any signal. */
  pidStart?: string;
  /** Chrome DevTools browser UUID from /json/version; verified before CDP Browser.close. */
  browserId?: string;
  userDataDir: string;
  ownsUserDataDir: boolean;
  launchedAt: number;
}

export interface CloseOrgBrowsersResult {
  closed: number;
  skipped: number;
  alreadyDead: number;
}

function sanitizeLeasePart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
}

function leaseFilename(org: string, run: string, port: number): string {
  return `${sanitizeLeasePart(org)}__${sanitizeLeasePart(run)}__${port}.json`;
}

/** Directory holding org-run browser ownership leases for this process env,
 *  or null when not running inside an org run. */
export function orgLeaseDirFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!env.MONOMIND_ORG_NAME || !env.MONOMIND_ORG_RUN) return null;
  if (env.MONOMIND_ORG_BROWSER_LEASES_DIR) return env.MONOMIND_ORG_BROWSER_LEASES_DIR;
  if (env.MONOMIND_ORG_ROOT) {
    return join(env.MONOMIND_ORG_ROOT, '.monomind', 'monobrowse', 'org-leases');
  }
  return join(homedir(), '.monomind', 'monobrowse', 'org-leases');
}

function windowsProcField(pid: number, expr: string): string | undefined {
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { ${expr} }`,
      ],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

/** Kernel process start identity that changes when a PID is reused. */
export function processStartId(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const start = fields[22 - 3];
    if (start) {
      let boot = '';
      try {
        boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      } catch {
        /* start time alone still identifies the process within this boot */
      }
      return `linux:${boot}:${start}`;
    }
  } catch {
    /* non-Linux or process exited */
  }
  if (process.platform === 'win32') {
    const at = windowsProcField(
      pid,
      'if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") }',
    );
    return at ? `win32:${at}` : undefined;
  }
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
    }).trim();
    return out ? `ps:${out}` : undefined;
  } catch {
    return undefined;
  }
}

export function sameStartId(recorded: string, now: string): boolean | undefined {
  const kind = (id: string) => id.slice(0, id.indexOf(':') + 1);
  if (kind(recorded) !== kind(now)) return undefined;
  if (kind(recorded) !== 'linux:') return recorded === now;
  const split = (id: string) => {
    const rest = id.slice('linux:'.length);
    const at = rest.lastIndexOf(':');
    return { boot: rest.slice(0, at), start: rest.slice(at + 1) };
  };
  const a = split(recorded);
  const b = split(now);
  if (a.boot && b.boot && a.boot !== b.boot) return false;
  return a.start === b.start;
}

function processCommandLine(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (raw) return raw.replaceAll('\0', ' ').trim();
  } catch {
    /* non-Linux or gone */
  }
  if (process.platform === 'win32') {
    return windowsProcField(pid, '$p.CommandLine');
  }
  try {
    const out = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'args='], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function matchesUserDataDir(cmdline: string, userDataDir: string): boolean {
  if (!userDataDir) return false;
  if (cmdline.includes(`--user-data-dir=${userDataDir}`)) return true;
  try {
    const real = realpathSync(userDataDir);
    if (cmdline.includes(`--user-data-dir=${real}`)) return true;
  } catch {
    /* directory may already be gone */
  }
  return false;
}

type ProcessOwnership = 'verified' | 'dead' | 'unverified';

/** Fail-closed ownership check for signaling a recorded PID:
 *  requires live same-user PID + matching kernel pidStart + matching
 *  `--user-data-dir=` in the process command line. */
function verifyOwnedBrowserProcess(lease: OrgBrowserLease): ProcessOwnership {
  if (!Number.isInteger(lease.pid) || lease.pid <= 0) return 'dead';
  try {
    process.kill(lease.pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM' ? 'unverified' : 'dead';
  }
  if (!lease.pidStart) return 'unverified';
  const liveStart = processStartId(lease.pid);
  if (!liveStart || sameStartId(lease.pidStart, liveStart) !== true) return 'unverified';
  const cmdline = processCommandLine(lease.pid);
  if (!cmdline || !matchesUserDataDir(cmdline, lease.userDataDir)) return 'unverified';
  return 'verified';
}

/** Record an ownership lease for a browser that `launchBrowser` just spawned
 *  inside an org run. Never called on the attach path. Best-effort. */
export function recordOrgBrowserLease(opts: {
  port: number;
  pid: number;
  browserId?: string;
  userDataDir: string;
  ownsUserDataDir: boolean;
  env?: NodeJS.ProcessEnv;
}): void {
  const env = opts.env ?? process.env;
  const dir = orgLeaseDirFromEnv(env);
  if (!dir || !env.MONOMIND_ORG_NAME || !env.MONOMIND_ORG_RUN) return;
  try {
    mkdirSync(dir, { recursive: true });
    const lease: OrgBrowserLease = {
      v: 1,
      org: env.MONOMIND_ORG_NAME,
      run: env.MONOMIND_ORG_RUN,
      ...(env.MONOMIND_ORG_ROLE ? { role: env.MONOMIND_ORG_ROLE } : {}),
      port: opts.port,
      pid: opts.pid,
      pidStart: processStartId(opts.pid),
      ...(opts.browserId ? { browserId: opts.browserId } : {}),
      userDataDir: opts.userDataDir,
      ownsUserDataDir: opts.ownsUserDataDir,
      launchedAt: Date.now(),
    };
    writeFileSync(
      join(dir, leaseFilename(lease.org, lease.run, lease.port)),
      JSON.stringify(lease),
      { encoding: 'utf8', mode: 0o600 },
    );
  } catch {
    /* best-effort — never break a browser launch */
  }
}

/** Drop the current org run's lease for `port` once the browser closes cleanly. */
export function removeOrgBrowserLeaseForPort(
  port: number,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const dir = orgLeaseDirFromEnv(env);
  if (!dir || !env.MONOMIND_ORG_NAME || !env.MONOMIND_ORG_RUN) return;
  try {
    rmSync(join(dir, leaseFilename(env.MONOMIND_ORG_NAME, env.MONOMIND_ORG_RUN, port)), {
      force: true,
    });
  } catch {
    /* best-effort */
  }
}

function parseLease(raw: string): OrgBrowserLease | null {
  try {
    const d = JSON.parse(raw) as Partial<OrgBrowserLease>;
    if (
      d.v !== 1 ||
      typeof d.org !== 'string' ||
      typeof d.run !== 'string' ||
      typeof d.port !== 'number' ||
      !Number.isInteger(d.port) ||
      typeof d.pid !== 'number' ||
      !Number.isInteger(d.pid) ||
      typeof d.userDataDir !== 'string'
    ) {
      return null;
    }
    return {
      v: 1,
      org: d.org,
      run: d.run,
      role: typeof d.role === 'string' ? d.role : undefined,
      port: d.port,
      pid: d.pid,
      pidStart: typeof d.pidStart === 'string' ? d.pidStart : undefined,
      browserId: typeof d.browserId === 'string' ? d.browserId : undefined,
      userDataDir: d.userDataDir,
      ownsUserDataDir: d.ownsUserDataDir === true,
      launchedAt: typeof d.launchedAt === 'number' ? d.launchedAt : 0,
    };
  } catch {
    return null;
  }
}

function signalVerifiedProcess(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  // launchOnFreePort spawns detached on POSIX, making pid its own process group
  // leader; signaling -pid tears down renderer/GPU helpers too when present.
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* fall through to direct pid */
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    /* already exited */
  }
}

async function waitWhileVerified(lease: OrgBrowserLease, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (verifyOwnedBrowserProcess(lease) !== 'verified') return true;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return verifyOwnedBrowserProcess(lease) !== 'verified';
}

async function fetchWsUrlBounded(port: number, timeoutMs: number): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetchBrowserWebSocketUrl(port).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function sendCdpBrowserClose(wsUrl: string, timeoutMs: number): Promise<boolean> {
  const client = new CdpClient();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        await client.connect(wsUrl);
        await client.send('Browser.close', {});
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('CDP Browser.close timed out')), timeoutMs);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    try {
      client.close();
    } catch {
      /* already closed */
    }
  }
}

/** Close every browser proven by a recorded ownership lease to belong to
 *  `(orgName, runId)`. Never matches by process name, never sends CDP
 *  Browser.close when `browserId` mismatches, and never signals a PID unless
 *  its kernel `pidStart` and `--user-data-dir` both match the recorded lease. */
export async function closeOrgBrowsers(opts: {
  leasesDir: string;
  orgName: string;
  runId: string;
  cdpTimeoutMs?: number;
}): Promise<CloseOrgBrowsersResult> {
  const cdpTimeoutMs = opts.cdpTimeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
  const result: CloseOrgBrowsersResult = { closed: 0, skipped: 0, alreadyDead: 0 };
  let entries: string[];
  try {
    entries = await readdir(opts.leasesDir);
  } catch {
    return result;
  }

  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const filePath = join(opts.leasesDir, entry);
    let lease: OrgBrowserLease | null = null;
    try {
      lease = parseLease(await readFile(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!lease || lease.org !== opts.orgName || lease.run !== opts.runId) continue;

    let closedThis = false;
    let foreignBrowserOnPort = false;
    const wsUrl = await fetchWsUrlBounded(lease.port, cdpTimeoutMs);
    const liveBrowserId = browserIdOf(wsUrl ?? undefined);
    const procState = verifyOwnedBrowserProcess(lease);

    if (wsUrl) {
      const cdpMatches =
        Boolean(lease.browserId && liveBrowserId === lease.browserId) ||
        (!lease.browserId && procState === 'verified');
      if (cdpMatches) {
        const sent = await sendCdpBrowserClose(wsUrl, cdpTimeoutMs);
        if (sent) {
          closedThis = true;
          if (procState === 'verified' && !(await waitWhileVerified(lease, EXIT_GRACE_MS))) {
            if (verifyOwnedBrowserProcess(lease) === 'verified') {
              signalVerifiedProcess(lease.pid, 'SIGKILL');
            }
          }
        }
      } else if (lease.browserId && liveBrowserId !== lease.browserId) {
        foreignBrowserOnPort = true;
      }
    }

    if (!closedThis) {
      const currentState = verifyOwnedBrowserProcess(lease);
      if (currentState === 'verified') {
        signalVerifiedProcess(lease.pid, 'SIGTERM');
        if (!(await waitWhileVerified(lease, SIGTERM_GRACE_MS))) {
          if (verifyOwnedBrowserProcess(lease) === 'verified') {
            signalVerifiedProcess(lease.pid, 'SIGKILL');
          }
        }
        closedThis = true;
      } else if (currentState === 'unverified' || foreignBrowserOnPort) {
        result.skipped++;
        await rm(filePath, { force: true }).catch(() => {});
        continue;
      } else {
        result.alreadyDead++;
      }
    }

    if (closedThis) result.closed++;
    if (lease.ownsUserDataDir && !isPidAlive(lease.pid)) {
      await removeOwnedProfileDir(lease.userDataDir, { pid: lease.pid });
    } else if (lease.ownsUserDataDir && closedThis) {
      await removeOwnedProfileDir(lease.userDataDir, { pid: lease.pid });
    }
    await rm(filePath, { force: true }).catch(() => {});
  }

  return result;
}
