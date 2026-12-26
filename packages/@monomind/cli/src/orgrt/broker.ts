// packages/@monomind/cli/src/orgrt/broker.ts
// monolean: file-based local broker for cross-process org discovery (different
// `monomind org` processes / project directories, same machine). Upgrade path:
// a real network registry when cross-machine discovery is needed.
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ownStartId, recordedPidLiveness } from './run-liveness.js';
import { ORG_NAME_RE } from './types.js';

export interface BrokerEntry {
  url: string;
  pid: number;
  /** The process's start identity (run-liveness.ts): tells a reused pid apart. */
  pidStart?: string;
  updatedAt: number;
  /** Set by lookupOrg: the heartbeat is old but the owner is still running. */
  stale?: true;
  credential?: string;
  /** M4: the hosting daemon's project root — one root is one trust domain. */
  root?: string;
}

/** M4: canonical form of a project root for trust-domain comparison. */
export function normalizeRoot(root: string): string {
  const abs = resolve(root);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

const DEFAULT_STALE_MS = 90_000;

/** Normalize credential: trim whitespace, reject empty/oversized values. */
export function normalizeCredential(cred: string | undefined): string | undefined {
  if (cred === undefined || cred === null) return undefined;
  if (typeof cred !== 'string') return undefined;
  const trimmed = cred.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return undefined;
  return trimmed;
}

export function defaultRegistryDir(): string {
  return process.env.MONOMIND_ORGRT_BROKER_DIR || join(homedir(), '.monomind', 'orgrt-broker');
}

/** Where the OPERATOR credential lives — deliberately not the broker registry.
 *  The registry entry is the agent-facing credential: every org process on the
 *  machine reads it to deliver messages, so anything in it must be assumed
 *  visible to agents. The operator credential authorizes human decisions
 *  (approvals, gates, answers) and is only read by the `org` CLI. */
export function defaultOperatorDir(): string {
  return process.env.MONOMIND_ORGRT_OPERATOR_DIR || join(homedir(), '.monomind', 'orgrt-operator');
}

function entryPath(name: string, dir: string): string {
  if (!ORG_NAME_RE.test(name)) throw new Error(`invalid org name for broker registry: ${name}`);
  return join(dir, `${name}.json`);
}

/** Atomic owner-only write (tmp + same-directory rename) shared by both registries. */
function writeEntry(dest: string, data: unknown): void {
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, dest);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* never created, or already gone */
    }
    throw err;
  }
}

/** Publish the operator credential for org `name` so `org approve/deny/answer/gate-*`
 *  can authenticate to the hosting daemon's human-decision routes. */
export function writeOperatorCredential(
  name: string,
  credential: string,
  dir = defaultOperatorDir(),
): void {
  mkdirSync(dir, { recursive: true });
  writeEntry(entryPath(name, dir), { credential, pid: process.pid, updatedAt: Date.now() });
}

export function readOperatorCredential(
  name: string,
  dir = defaultOperatorDir(),
): string | undefined {
  try {
    const entry = JSON.parse(readFileSync(entryPath(name, dir), 'utf8')) as { credential?: string };
    return normalizeCredential(entry.credential);
  } catch {
    return undefined;
  }
}

export function removeOperatorCredential(name: string, dir = defaultOperatorDir()): void {
  try {
    unlinkSync(entryPath(name, dir));
  } catch {
    /* already gone */
  }
}

/** Publish that this process hosts org `name`, reachable via `url`. Call again periodically (heartbeat) — see BrokerLease.
 *  Writes via tmp+rename (same-directory rename is atomic on POSIX/NTFS) so a concurrent lookupOrg() never observes a
 *  partially-written entry — this file is rewritten every heartbeat (default 20s) while other processes may read it. */
export function registerOrg(
  name: string,
  url: string,
  dir = defaultRegistryDir(),
  credential?: string,
  root?: string,
): void {
  mkdirSync(dir, { recursive: true });
  const normalizedCred = normalizeCredential(credential);
  const entry: BrokerEntry = {
    url,
    pid: process.pid,
    pidStart: ownStartId(),
    updatedAt: Date.now(),
    ...(normalizedCred ? { credential: normalizedCred } : {}),
    ...(root ? { root: normalizeRoot(root) } : {}),
  };
  // SEC: the entry carries this org's agent credential in plaintext —
  // restrict to owner-only so other local users can't read it off disk.
  writeEntry(entryPath(name, dir), entry);
}

/** Remove this process's registration for `name` (best effort). */
export function unregisterOrg(name: string, dir = defaultRegistryDir()): void {
  try {
    unlinkSync(entryPath(name, dir));
  } catch {
    /* already gone */
  }
}

/** Find which process (if any) currently hosts org `name`. Null if never registered or its owner
 *  crashed without cleanup. An old heartbeat alone does not say that: after a host sleep every one
 *  is old, so a live owner's entry is returned marked `stale`. */
export function lookupOrg(
  name: string,
  dir = defaultRegistryDir(),
  staleMs = DEFAULT_STALE_MS,
): BrokerEntry | null {
  try {
    const entry = JSON.parse(readFileSync(entryPath(name, dir), 'utf8')) as BrokerEntry;
    if (Date.now() - entry.updatedAt < staleMs) return entry;
    return recordedPidLiveness(entry.pid, entry.pidStart) === 'alive'
      ? { ...entry, stale: true }
      : null;
  } catch {
    return null;
  }
}

/** Keeps a broker registration alive with periodic heartbeats until stop() is called.
 *  `credential` is the org's AGENT credential (published in the registry entry);
 *  `operator` is the daemon's operator credential, written to its own directory
 *  and never into the registry entry. */
export class BrokerLease {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private name: string,
    private url: string,
    private dir: string = defaultRegistryDir(),
    private intervalMs = 20_000,
    private credential?: string,
    private operator?: { credential: string; dir?: string },
    /** M4: the daemon's project root, published in the registry entry. */
    private root?: string,
  ) {}

  private publish(): void {
    registerOrg(this.name, this.url, this.dir, this.credential, this.root);
    if (this.operator)
      writeOperatorCredential(this.name, this.operator.credential, this.operator.dir);
  }

  start(): void {
    this.publish();
    // A failed heartbeat (ENOSPC, EDQUOT, EACCES) must not escape the timer:
    // `org serve` turns an uncaughtException into a process exit that takes
    // every hosted org down. The entry just goes stale until a write succeeds.
    this.timer = setInterval(() => {
      try {
        this.publish();
      } catch (err) {
        console.error(
          `[broker] heartbeat for org "${this.name}" failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    unregisterOrg(this.name, this.dir);
    if (this.operator) removeOperatorCredential(this.name, this.operator.dir);
  }
}
