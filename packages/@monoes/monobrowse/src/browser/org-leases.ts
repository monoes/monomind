// packages/@monoes/monobrowse/src/browser/org-leases.ts
// Ownership leases for browsers launched inside a monomind org run.
// Because lease files live in a role-writable directory, teardown fails closed:
// reject symlinked leases and out-of-range ports/pids, require userDataDir to
// pass isOwnedProfileDir(), and verify kernel pidStart + exact --user-data-dir
// argument on the live process BEFORE any CDP Browser.close or process signal.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { browserIdOf, fetchBrowserWebSocketUrl } from './browser-discovery.js';
import { CdpClient } from './cdp.js';
import { isOwnedProfileDir, removeOwnedProfileDir } from './profile-dir.js';

const DEFAULT_CDP_TIMEOUT_MS = 2500;
const EXIT_GRACE_MS = 3000;
const SIGTERM_GRACE_MS = 500;
const POLL_MS = 50;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const MAX_PID = 4_194_304;

export interface OrgBrowserLease {
  v: 1;
  org: string;
  run: string;
  role?: string;
  port: number;
  pid: number;
  /** Kernel start identity of `pid` at launch time; verified before any action. */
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

type ProcArgs = { kind: 'argv'; args: string[] } | { kind: 'line'; line: string };

function readProcessArgs(pid: number): ProcArgs | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (raw) return { kind: 'argv', args: raw.split('\0').filter(Boolean) };
  } catch {
    /* non-Linux or gone */
  }
  if (process.platform === 'win32') {
    const line = windowsProcField(pid, '$p.CommandLine');
    return line ? { kind: 'line', line } : undefined;
  }
  try {
    const out = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'args='], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out ? { kind: 'line', line: out } : undefined;
  } catch {
    return undefined;
  }
}

function isTokenBoundary(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch) || ch === '"' || ch === "'";
}

/** Exact `--user-data-dir=<dir>` match: `/a/b` never matches `/a/bc` or `/a/b/sub`. */
function hasExactUserDataDirArg(procArgs: ProcArgs, userDataDir: string): boolean {
  if (!userDataDir) return false;
  const dirs = new Set<string>([userDataDir]);
  try {
    dirs.add(realpathSync(userDataDir));
  } catch {
    /* directory may already be gone */
  }
  if (procArgs.kind === 'argv') {
    for (const dir of dirs) {
      if (procArgs.args.includes(`--user-data-dir=${dir}`)) return true;
    }
    return false;
  }
  const line = procArgs.line;
  for (const dir of dirs) {
    for (const token of [`--user-data-dir=${dir}`, `--user-data-dir="${dir}"`]) {
      let from = 0;
      while (from <= line.length - token.length) {
        const idx = line.indexOf(token, from);
        if (idx === -1) break;
        const before = idx > 0 ? line[idx - 1] : undefined;
        const after = line[idx + token.length];
        if (isTokenBoundary(before) && isTokenBoundary(after)) return true;
        from = idx + 1;
      }
    }
  }
  return false;
}

type ProcessOwnership = 'verified' | 'dead' | 'unverified';

/** Fail-closed ownership check for acting on a recorded lease:
 *  requires live same-user PID + matching kernel pidStart + exact
 *  `--user-data-dir=<userDataDir>` argument on the live process. */
function verifyOwnedBrowserProcess(lease: OrgBrowserLease): ProcessOwnership {
  if (!Number.isInteger(lease.pid) || lease.pid <= 1 || lease.pid === process.pid) {
    return 'unverified';
  }
  try {
    process.kill(lease.pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM' ? 'unverified' : 'dead';
  }
  if (!lease.pidStart) return 'unverified';
  const liveStart = processStartId(lease.pid);
  if (!liveStart || sameStartId(lease.pidStart, liveStart) !== true) return 'unverified';
  const procArgs = readProcessArgs(lease.pid);
  if (!procArgs || !hasExactUserDataDirArg(procArgs, lease.userDataDir)) return 'unverified';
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
      d.port < MIN_PORT ||
      d.port > MAX_PORT ||
      typeof d.pid !== 'number' ||
      !Number.isInteger(d.pid) ||
      d.pid <= 1 ||
      d.pid > MAX_PID ||
      d.pid === process.pid ||
      typeof d.userDataDir !== 'string' ||
      !isAbsolute(d.userDataDir)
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
 *  `(orgName, runId)`. Rejects symlinked lease files and invalid ports/pids,
 *  requires `isOwnedProfileDir(userDataDir)`, and verifies kernel `pidStart`
 *  plus exact `--user-data-dir` argument BEFORE any CDP close or signal. */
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
    try {
      const st = await lstat(filePath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch {
      continue;
    }

    let lease: OrgBrowserLease | null = null;
    try {
      lease = parseLease(await readFile(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!lease || lease.org !== opts.orgName || lease.run !== opts.runId) continue;

    // Untrusted lease file: require an owned monobrowse temp profile dir AND
    // a verified live process before ANY CDP Browser.close or process signal.
    if (!(await isOwnedProfileDir(lease.userDataDir))) {
      result.skipped++;
      await rm(filePath, { force: true }).catch(() => {});
      continue;
    }

    const procState = verifyOwnedBrowserProcess(lease);
    if (procState === 'dead') {
      result.alreadyDead++;
      if (lease.ownsUserDataDir) {
        await removeOwnedProfileDir(lease.userDataDir, { pid: lease.pid });
      }
      await rm(filePath, { force: true }).catch(() => {});
      continue;
    }
    if (procState !== 'verified') {
      result.skipped++;
      await rm(filePath, { force: true }).catch(() => {});
      continue;
    }

    let closedThis = false;
    const wsUrl = await fetchWsUrlBounded(lease.port, cdpTimeoutMs);
    const liveBrowserId = browserIdOf(wsUrl ?? undefined);
    if (wsUrl && (!lease.browserId || liveBrowserId === lease.browserId)) {
      const sent = await sendCdpBrowserClose(wsUrl, cdpTimeoutMs);
      if (sent) {
        closedThis = true;
        if (!(await waitWhileVerified(lease, EXIT_GRACE_MS))) {
          if (verifyOwnedBrowserProcess(lease) === 'verified') {
            signalVerifiedProcess(lease.pid, 'SIGKILL');
          }
        }
      }
    }

    if (!closedThis && verifyOwnedBrowserProcess(lease) === 'verified') {
      signalVerifiedProcess(lease.pid, 'SIGTERM');
      if (!(await waitWhileVerified(lease, SIGTERM_GRACE_MS))) {
        if (verifyOwnedBrowserProcess(lease) === 'verified') {
          signalVerifiedProcess(lease.pid, 'SIGKILL');
        }
      }
      closedThis = true;
    }

    if (closedThis) result.closed++;
    if (lease.ownsUserDataDir) {
      await removeOwnedProfileDir(lease.userDataDir, { pid: lease.pid });
    }
    await rm(filePath, { force: true }).catch(() => {});
  }

  return result;
}
