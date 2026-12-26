import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  registerOrg, unregisterOrg, lookupOrg, lookupOrgWaiting, BrokerLease,
  writeOperatorCredential, readOperatorCredential, removeOperatorCredential,
} from '../../src/orgrt/broker.js';
import { deliverRemote } from '../../src/orgrt/cross-org-remote.js';
import type { OrgDaemon } from '../../src/orgrt/daemon.js';

describe('broker registry', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'broker-')); });

  it('registers and looks up an org', () => {
    registerOrg('alpha', 'http://127.0.0.1:9001', dir);
    const entry = lookupOrg('alpha', dir);
    expect(entry?.url).toBe('http://127.0.0.1:9001');
    expect(entry?.pid).toBe(process.pid);
  });

  it('returns null for an org that was never registered', () => {
    expect(lookupOrg('nobody-here', dir)).toBeNull();
  });

  it('unregister removes the entry', () => {
    registerOrg('alpha', 'http://127.0.0.1:9001', dir);
    unregisterOrg('alpha', dir);
    expect(lookupOrg('alpha', dir)).toBeNull();
    expect(existsSync(join(dir, 'alpha.json'))).toBe(false);
  });

  /** Rewrites fields of the registered entry, as another owner would have. */
  const edit = (patch: Record<string, unknown>) => {
    const file = join(dir, 'alpha.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...patch }));
  };

  it('treats a stale registration (owner crashed without cleanup) as unregistered', () => {
    registerOrg('alpha', 'http://127.0.0.1:9001', dir);
    edit({ pid: spawnSync(process.execPath, ['-e', '']).pid }); // exited
    // staleMs=0 means "any age counts as stale"
    expect(lookupOrg('alpha', dir, 0)).toBeNull();
  });

  it('a stale registration whose pid now names another process is gone too', () => {
    registerOrg('alpha', 'http://127.0.0.1:9001', dir);
    const start = JSON.parse(readFileSync(join(dir, 'alpha.json'), 'utf8')).pidStart;
    expect(start).toBeTruthy();
    edit({ pidStart: `${start}0` });
    expect(lookupOrg('alpha', dir, 0)).toBeNull();
  });

  it('keeps the entry of a live owner after a sleep, marked stale', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      registerOrg('alpha', 'http://127.0.0.1:9001', dir, 'secret');
      expect(lookupOrg('alpha', dir)?.stale).toBeUndefined();
      vi.setSystemTime(Date.now() + 5 * 60_000);
      expect(lookupOrg('alpha', dir)).toMatchObject({ credential: 'secret', stale: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects unsafe org names to prevent path escapes via the registry file path', () => {
    expect(() => registerOrg('../../etc/passwd', 'http://x', dir)).toThrow();
  });

  it('enforces SAFE_NAME regex: requires alphanumerics, hyphens, underscores only', () => {
    // Valid names
    expect(() => registerOrg('valid-name_123', 'http://x', dir)).not.toThrow();
    expect(() => registerOrg('Alpha', 'http://x', dir)).not.toThrow();
    expect(() => registerOrg('a-b', 'http://x', dir)).not.toThrow();
    // The CLI accepts 1-char org names, so the broker must register them too
    expect(() => registerOrg('a', 'http://x', dir)).not.toThrow();
    expect(lookupOrg('a', dir)?.url).toBe('http://x');
    expect(() => registerOrg('a'.repeat(64), 'http://x', dir)).not.toThrow();

    // Invalid names
    expect(() => registerOrg('a'.repeat(65), 'http://x', dir)).toThrow(); // max 64 chars
    expect(() => registerOrg('name with spaces', 'http://x', dir)).toThrow();
    expect(() => registerOrg('name.with.dots', 'http://x', dir)).toThrow();
    expect(() => registerOrg('name@with_special', 'http://x', dir)).toThrow();
    expect(() => registerOrg('-starts-with-dash', 'http://x', dir)).toThrow(); // must start alphanumerically
    expect(() => registerOrg('_starts-with-underscore', 'http://x', dir)).toThrow();
  });
});

describe('BrokerLease', () => {
  it('registers on start and heartbeats on an interval, unregisters on stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'broker-lease-'));
    const lease = new BrokerLease('alpha', 'http://127.0.0.1:9001', dir, 50);
    lease.start();
    expect(lookupOrg('alpha', dir)).not.toBeNull();

    const first = lookupOrg('alpha', dir)!.updatedAt;
    await new Promise(r => setTimeout(r, 120));
    const second = lookupOrg('alpha', dir)!.updatedAt;
    expect(second).toBeGreaterThanOrEqual(first); // heartbeat re-wrote it

    lease.stop();
    expect(lookupOrg('alpha', dir)).toBeNull();
  });

  it('stores and retrieves credential in the broker entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'broker-cred-'));
    const testCred = 'test-credential-abc123';
    registerOrg('secure', 'http://127.0.0.1:9001', dir, testCred);
    const entry = lookupOrg('secure', dir);
    expect(entry?.credential).toBe(testCred);
  });

  it('normalizes empty/invalid credentials to undefined', () => {
    const dir = mkdtempSync(join(tmpdir(), 'broker-cred-norm-'));
    registerOrg('test', 'http://127.0.0.1:9001', dir, '');
    const entry1 = lookupOrg('test', dir);
    expect(entry1?.credential).toBeUndefined();

    registerOrg('test2', 'http://127.0.0.1:9002', dir, '  ');
    const entry2 = lookupOrg('test2', dir);
    expect(entry2?.credential).toBeUndefined();
  });
});

// The broker entry is the AGENT-facing credential: it authorizes delivery only
// and is deliberately readable by every org process on the machine. The
// operator credential authorizes human decisions (approvals, gates, answers)
// and must never ride in that entry.
describe('operator credential', () => {
  it('round-trips through its own directory, never the broker registry', () => {
    const brokerDir = mkdtempSync(join(tmpdir(), 'broker-op-'));
    const operatorDir = mkdtempSync(join(tmpdir(), 'operator-op-'));
    writeOperatorCredential('alpha', 'op-secret-123', operatorDir);
    expect(readOperatorCredential('alpha', operatorDir)).toBe('op-secret-123');
    expect(readOperatorCredential('alpha', brokerDir)).toBeUndefined();
    expect(lookupOrg('alpha', brokerDir)).toBeNull();
    removeOperatorCredential('alpha', operatorDir);
    expect(readOperatorCredential('alpha', operatorDir)).toBeUndefined();
  });

  it('rejects unsafe org names the same way the broker does', () => {
    const operatorDir = mkdtempSync(join(tmpdir(), 'operator-safe-'));
    expect(() => writeOperatorCredential('../../etc/passwd', 'x', operatorDir)).toThrow();
    expect(readOperatorCredential('../../etc/passwd', operatorDir)).toBeUndefined();
  });

  it('BrokerLease publishes the agent credential to the broker and the operator credential elsewhere, and removes both on stop', () => {
    const brokerDir = mkdtempSync(join(tmpdir(), 'broker-lease-op-'));
    const operatorDir = mkdtempSync(join(tmpdir(), 'operator-lease-op-'));
    const lease = new BrokerLease('alpha', 'http://127.0.0.1:9001', brokerDir, 50, 'agent-cred', {
      credential: 'operator-cred',
      dir: operatorDir,
    });
    lease.start();
    const entry = lookupOrg('alpha', brokerDir);
    expect(entry?.credential).toBe('agent-cred');
    expect(JSON.stringify(entry)).not.toContain('operator-cred');
    expect(readOperatorCredential('alpha', operatorDir)).toBe('operator-cred');
    expect(existsSync(join(brokerDir, 'alpha.json'))).toBe(true);
    expect(existsSync(join(operatorDir, 'alpha.json'))).toBe(true);

    lease.stop();
    expect(lookupOrg('alpha', brokerDir)).toBeNull();
    expect(readOperatorCredential('alpha', operatorDir)).toBeUndefined();
  });

  it('a failing heartbeat write is logged, leaves no tmp file, and does not throw out of the timer', () => {
    vi.useFakeTimers();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const dir = mkdtempSync(join(tmpdir(), 'broker-lease-fail-'));
      const lease = new BrokerLease('alpha', 'http://127.0.0.1:9001', dir, 50);
      lease.start();
      // rename(file -> directory) fails, the way a full disk or a revoked
      // permission fails the heartbeat write in production.
      rmSync(join(dir, 'alpha.json'));
      mkdirSync(join(dir, 'alpha.json'));

      expect(() => vi.advanceTimersByTime(200)).not.toThrow();
      expect(err).toHaveBeenCalled();
      expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

      rmSync(join(dir, 'alpha.json'), { recursive: true });
      vi.advanceTimersByTime(60);
      expect(lookupOrg('alpha', dir)).not.toBeNull(); // the lease recovers once the fault clears
      lease.stop();
    } finally {
      err.mockRestore();
      vi.useRealTimers();
    }
  });

  it('registerOrg removes its tmp file when the rename fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'broker-tmp-'));
    mkdirSync(join(dir, 'alpha.json'));
    expect(() => registerOrg('alpha', 'http://127.0.0.1:9001', dir)).toThrow();
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

/** Entries as 2.36.0 wrote them carry no start identity, so nothing verifies the pid. */
describe('broker entry without a start identity', () => {
  const HOUR = 3_600_000;
  /** A live process that is not this one: what a reused pid looks like. */
  const OTHER = process.ppid;
  const old = (dir: string, ageMs: number, extra: Record<string, unknown> = {}): void =>
    writeFileSync(
      join(dir, 'alpha.json'),
      JSON.stringify({ url: 'http://127.0.0.1:1', pid: OTHER, updatedAt: Date.now() - ageMs, ...extra }),
    );
  const fresh = () => mkdtempSync(join(tmpdir(), 'broker-old-'));
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts as live for a day after its last beat, then as gone', () => {
    const dir = fresh();
    old(dir, 23 * HOUR);
    expect(lookupOrg('alpha', dir)?.stale).toBe(true);
    old(dir, 72 * HOUR);
    expect(lookupOrg('alpha', dir)).toBeNull();
  });

  it('a start identity that cannot be compared does not make a stale entry live', () => {
    const dir = fresh();
    old(dir, HOUR, { pidStart: 'elsewhere:1' });
    expect(lookupOrg('alpha', dir)).toBeNull();
  });

  it('is gone for a caller that watched it a whole grace without a beat', async () => {
    const dir = fresh();
    vi.useFakeTimers();
    old(dir, HOUR);
    let result: unknown = 'waiting';
    void lookupOrgWaiting('alpha', dir).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(result).toBe('waiting');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(result).toBeNull();
  });

  it('is live for a caller that saw it beat, however old it was', async () => {
    const dir = fresh();
    vi.useFakeTimers();
    old(dir, 72 * HOUR);
    const found = lookupOrgWaiting('alpha', dir);
    await vi.advanceTimersByTimeAsync(15_000);
    old(dir, 0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await found).toMatchObject({ pid: OTHER });
  });

  it('a message to it wakes the local org once it stayed quiet', async () => {
    const dir = fresh();
    const root = fresh();
    vi.useFakeTimers();
    old(dir, 72 * HOUR);
    const autoWake = vi.fn();
    const daemon = { root, opts: { brokerDir: dir }, hasOrgDef: () => true, autoWake };
    const sent = deliverRemote(
      daemon as unknown as OrgDaemon,
      'beta', 'boss', 'alpha', 'boss', 'alpha:boss', 'hi', 'there', undefined, 'm1',
    );
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await sent).toContain('queued');
    expect(autoWake).toHaveBeenCalledWith('alpha');
  });
});

describe('a lease whose org another process took over', () => {
  it('leaves the new owner\'s broker entry and operator credential on stop', () => {
    const brokerDir = mkdtempSync(join(tmpdir(), 'broker-taken-'));
    const operatorDir = mkdtempSync(join(tmpdir(), 'operator-taken-'));
    const lease = new BrokerLease('alpha', 'http://127.0.0.1:9001', brokerDir, 60_000, 'a', {
      credential: 'mine',
      dir: operatorDir,
    });
    lease.start();
    for (const [dir, patch] of [
      [brokerDir, { pid: process.ppid, credential: 'theirs' }],
      [operatorDir, { pid: process.ppid, credential: 'theirs' }],
    ] as const) {
      const file = join(dir, 'alpha.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...patch }));
    }
    lease.stop();
    expect(lookupOrg('alpha', brokerDir)?.credential).toBe('theirs');
    expect(readOperatorCredential('alpha', operatorDir)).toBe('theirs');
  });
});
