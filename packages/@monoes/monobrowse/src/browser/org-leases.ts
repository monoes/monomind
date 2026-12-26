// packages/@monoes/monobrowse/src/browser/org-leases.ts
// Ownership leases for browsers launched inside a monomind org run.
// Because lease files live in a role-writable directory, teardown fails closed:
// reject symlinked leases and out-of-range ports/pids, require userDataDir to
// pass isOwnedProfileDir(), verify kernel pidStart + exact --user-data-dir
// argument on the live process, and terminate ONLY by signalling that verified
// pid (SIGTERM, wait, SIGKILL). Never connect to any port recorded in a lease.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  hasExactUserDataDirArg,
  processStartId,
  readProcessArgs,
  sameStartId,
} from './org-leases-proc.js';
import { isOwnedProfileDir, removeOwnedProfileDir } from './profile-dir.js';

export { processStartId, sameStartId };

const DEFAULT_TOTAL_TIMEOUT_MS = 5000;
const DEFAULT_SIGTERM_GRACE_MS = 1500;
const SIGKILL_WAIT_MS = 500;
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
  /** Kernel start identity of `pid` at launch time; verified before any signal. */
  pidStart?: string;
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

async function matchAllowedProfileRoot(
  userDataDir: string,
  allowedRoots: readonly string[],
): Promise<string | null> {
  for (const root of allowedRoots) {
    if (await isOwnedProfileDir(userDataDir, root)) return root;
  }
  return null;
}

/** Close every browser proven by a recorded ownership lease to belong to
 *  `(orgName, runId)` whose profile directory lies directly inside one of
 *  `allowedProfileRoots` (default `[tmpdir()]` — never taken from lease/env).
 *  Rejects symlinked leases and out-of-range ports/pids, verifies kernel
 *  `pidStart` + exact `--user-data-dir` arg, terminates ONLY by signalling
 *  the verified pid (SIGTERM, wait, SIGKILL) without ever contacting any port
 *  from a lease, and deletes a lease only once the process is dead or closed. */
export async function closeOrgBrowsers(opts: {
  leasesDir?: string;
  leasesDirs?: string[];
  allowedProfileRoots?: string[];
  orgName: string;
  runId: string;
  sigtermGraceMs?: number;
  totalTimeoutMs?: number;
}): Promise<CloseOrgBrowsersResult> {
  const sigtermGraceMs = opts.sigtermGraceMs ?? DEFAULT_SIGTERM_GRACE_MS;
  const deadline = Date.now() + (opts.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS);
  const result: CloseOrgBrowsersResult = { closed: 0, skipped: 0, alreadyDead: 0 };
  const dirs = [
    ...new Set([...(opts.leasesDirs ?? []), ...(opts.leasesDir ? [opts.leasesDir] : [])]),
  ];
  const allowedRoots = opts.allowedProfileRoots?.length ? opts.allowedProfileRoots : [tmpdir()];

  const candidateFiles: string[] = [];
  for (const dir of dirs) {
    try {
      for (const entry of await readdir(dir)) {
        if (entry.endsWith('.json')) candidateFiles.push(join(dir, entry));
      }
    } catch {
      /* dir absent or unreadable */
    }
  }
  if (candidateFiles.length === 0) return result;

  for (const filePath of candidateFiles) {
    if (Date.now() >= deadline) break;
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

    // Untrusted lease file: require an owned monobrowse profile directly inside
    // one of the daemon-trusted roots AND a verified live process before any
    // signal. Never delete a skipped lease; never contact lease.port.
    const matchedRoot = await matchAllowedProfileRoot(lease.userDataDir, allowedRoots);
    if (!matchedRoot) {
      result.skipped++;
      continue;
    }

    const procState = verifyOwnedBrowserProcess(lease);
    if (procState === 'dead') {
      result.alreadyDead++;
      if (lease.ownsUserDataDir) {
        await removeOwnedProfileDir(lease.userDataDir, { pid: lease.pid, root: matchedRoot });
      }
      await rm(filePath, { force: true }).catch(() => {});
      continue;
    }
    if (procState !== 'verified') {
      result.skipped++;
      continue;
    }

    signalVerifiedProcess(lease.pid, 'SIGTERM');
    const grace = Math.min(sigtermGraceMs, Math.max(100, deadline - Date.now()));
    if (!(await waitWhileVerified(lease, grace))) {
      if (verifyOwnedBrowserProcess(lease) === 'verified') {
        signalVerifiedProcess(lease.pid, 'SIGKILL');
        const killWait = Math.min(SIGKILL_WAIT_MS, Math.max(100, deadline - Date.now()));
        await waitWhileVerified(lease, killWait);
      }
    }

    result.closed++;
    if (lease.ownsUserDataDir) {
      await removeOwnedProfileDir(lease.userDataDir, { pid: lease.pid, root: matchedRoot });
    }
    await rm(filePath, { force: true }).catch(() => {});
  }

  return result;
}
