import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  promises,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  recordRoute,
  joinOutcome,
  joinLatestUnresolved,
  computeRoutingAccuracy,
  computeAdherence,
  readOutcomes,
  type RouteOutcomeRecord,
} from '../../src/monovector/route-outcomes.js';

function rec(over: Partial<RouteOutcomeRecord>): RouteOutcomeRecord {
  return {
    routeId: Math.random().toString(36).slice(2),
    ts: Date.now(),
    task: 'do a thing',
    recommendedAgent: 'coder',
    routingMethod: 'keyword',
    confidence: 0.5,
    learningMode: 'js',
    ...over,
  };
}

describe('computeRoutingAccuracy', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'route-acc-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns null accuracy with no outcome data', async () => {
    const acc = await computeRoutingAccuracy(dir, 100);
    expect(acc.accuracy).toBeNull();
    expect(acc.totalWithOutcome).toBe(0);
    expect(acc.byMode).toEqual({ native: null, js: null });
    expect(acc.recentVsPrior).toBeNull();
  });

  it('ignores records that have no measured outcome', async () => {
    await recordRoute(dir, rec({ routeId: 'r1' }));
    // r1 never joined → no measuredSuccess → not counted
    const acc = await computeRoutingAccuracy(dir, 100);
    expect(acc.totalWithOutcome).toBe(0);
    expect(acc.accuracy).toBeNull();
  });

  it('computes overall accuracy from joined outcomes', async () => {
    for (let i = 0; i < 4; i++) {
      const id = `r${i}`;
      await recordRoute(dir, rec({ routeId: id }));
      await joinOutcome(dir, id, { measuredSuccess: i < 3 }); // 3/4 succeed
    }
    const acc = await computeRoutingAccuracy(dir, 100);
    expect(acc.totalWithOutcome).toBe(4);
    expect(acc.accuracy).toBeCloseTo(0.75, 5);
  });

  it('reads metered and old-shape lines side by side', async () => {
    const metered = { provider: 'custom', latencyMs: 41, tokensIn: 120, tokensOut: 1, costUsd: 0.0002 };
    await recordRoute(dir, rec({ routeId: 'old' }));
    await recordRoute(dir, rec({ routeId: 'new', ...metered }));
    await joinOutcome(dir, 'old', { measuredSuccess: true });
    await joinOutcome(dir, 'new', { measuredSuccess: false });
    const all = await readOutcomes(dir);
    expect(all.find((r) => r.routeId === 'new')).toMatchObject(metered);
    expect(all.find((r) => r.routeId === 'old')?.latencyMs).toBeUndefined();
    const acc = await computeRoutingAccuracy(dir, 100);
    expect(acc.totalWithOutcome).toBe(2);
    expect(acc.accuracy).toBeCloseTo(0.5, 5);
  });

  it('splits accuracy by learning mode', async () => {
    // native: 2/2 succeed, js: 0/2 succeed
    await recordRoute(dir, rec({ routeId: 'n1', learningMode: 'native' }));
    await joinOutcome(dir, 'n1', { measuredSuccess: true });
    await recordRoute(dir, rec({ routeId: 'n2', learningMode: 'native' }));
    await joinOutcome(dir, 'n2', { measuredSuccess: true });
    await recordRoute(dir, rec({ routeId: 'j1', learningMode: 'js' }));
    await joinOutcome(dir, 'j1', { measuredSuccess: false });
    await recordRoute(dir, rec({ routeId: 'j2', learningMode: 'js' }));
    await joinOutcome(dir, 'j2', { measuredSuccess: false });

    const acc = await computeRoutingAccuracy(dir, 100);
    expect(acc.byMode.native).toBeCloseTo(1, 5);
    expect(acc.byMode.js).toBeCloseTo(0, 5);
  });

  it('reports a positive trend when recent half outperforms prior half', async () => {
    // prior half (first 4): all fail; recent half (last 4): all succeed
    for (let i = 0; i < 8; i++) {
      const id = `t${i}`;
      await recordRoute(dir, rec({ routeId: id }));
      await joinOutcome(dir, id, { measuredSuccess: i >= 4 });
    }
    const acc = await computeRoutingAccuracy(dir, 100);
    expect(acc.recentVsPrior).toBeCloseTo(1, 5); // 1.0 (recent) - 0.0 (prior)
  });

  it('respects the window by keeping only the most recent N with outcomes', async () => {
    for (let i = 0; i < 10; i++) {
      const id = `w${i}`;
      await recordRoute(dir, rec({ routeId: id }));
      // first 5 fail, last 5 succeed
      await joinOutcome(dir, id, { measuredSuccess: i >= 5 });
    }
    // window of 5 → only the last 5 (all success)
    const acc = await computeRoutingAccuracy(dir, 5);
    expect(acc.window).toBe(5);
    expect(acc.totalWithOutcome).toBe(5);
    expect(acc.accuracy).toBeCloseTo(1, 5);
  });
});

describe('joinLatestUnresolved', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'route-auto-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns null when there is no route data at all', async () => {
    const joined = await joinLatestUnresolved(dir, { measuredSuccess: true });
    expect(joined).toBeNull();
  });

  it('auto-correlates the most recent unresolved route', async () => {
    await recordRoute(dir, rec({ routeId: 'old' }));
    await recordRoute(dir, rec({ routeId: 'latest' }));
    const joined = await joinLatestUnresolved(dir, {
      agentActuallyUsed: 'tester',
      measuredSuccess: true,
    });
    expect(joined).toBe('latest');
    // The joined outcome now counts toward accuracy (1/1).
    const acc = await computeRoutingAccuracy(dir, 100);
    expect(acc.totalWithOutcome).toBe(1);
    expect(acc.accuracy).toBeCloseTo(1, 5);
  });

  it('skips already-joined records and joins the next unresolved one', async () => {
    await recordRoute(dir, rec({ routeId: 'unresolved' }));
    await recordRoute(dir, rec({ routeId: 'resolved' }));
    await joinOutcome(dir, 'resolved', { measuredSuccess: true });
    // The latest record (resolved) already has an outcome → fall through to 'unresolved'.
    const joined = await joinLatestUnresolved(dir, { measuredSuccess: false });
    expect(joined).toBe('unresolved');
  });

  it('does not correlate stale routes beyond the age window', async () => {
    const stale = Date.now() - 700_000; // > 10 min ago
    await recordRoute(dir, rec({ routeId: 'stale', ts: stale }));
    const joined = await joinLatestUnresolved(dir, { measuredSuccess: true });
    expect(joined).toBeNull();
    // Nothing joined → no measured outcome counted.
    const acc = await computeRoutingAccuracy(dir, 100);
    expect(acc.totalWithOutcome).toBe(0);
  });

  it('honors a custom age window', async () => {
    const ts = Date.now() - 5_000; // 5s ago
    await recordRoute(dir, rec({ routeId: 'recent', ts }));
    // 1ms window → too old to correlate
    const tooOld = await joinLatestUnresolved(dir, { measuredSuccess: true }, 1);
    expect(tooOld).toBeNull();
    // generous window → correlates
    const joined = await joinLatestUnresolved(dir, { measuredSuccess: true }, 60_000);
    expect(joined).toBe('recent');
  });
});

describe('computeAdherence', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'route-adh-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns null adherence with no joined data', async () => {
    const adh = await computeAdherence(dir);
    expect(adh.adherence).toBeNull();
    expect(adh.sample).toBe(0);
  });

  it('ignores routes with no agentActuallyUsed', async () => {
    await recordRoute(dir, rec({ routeId: 'r1', recommendedAgent: 'coder' }));
    // never joined → no agentActuallyUsed
    const adh = await computeAdherence(dir);
    expect(adh.sample).toBe(0);
    expect(adh.adherence).toBeNull();
  });

  it('computes the fraction where actual matched recommendation', async () => {
    // match
    await recordRoute(dir, rec({ routeId: 'm1', recommendedAgent: 'coder' }));
    await joinOutcome(dir, 'm1', { agentActuallyUsed: 'coder', measuredSuccess: true });
    // match
    await recordRoute(dir, rec({ routeId: 'm2', recommendedAgent: 'tester' }));
    await joinOutcome(dir, 'm2', { agentActuallyUsed: 'tester', measuredSuccess: true });
    // mismatch
    await recordRoute(dir, rec({ routeId: 'x1', recommendedAgent: 'coder' }));
    await joinOutcome(dir, 'x1', { agentActuallyUsed: 'reviewer', measuredSuccess: false });

    const adh = await computeAdherence(dir);
    expect(adh.sample).toBe(3);
    expect(adh.adherence).toBeCloseTo(2 / 3, 5);
  });
});

describe('route-outcomes.jsonl lock (shared with the prompt hook)', () => {
  let dir: string;
  const file = () => join(dir, 'route-outcomes.jsonl');
  const lock = () => `${file()}.lock`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'route-lock-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not rewrite the file while another process holds a fresh lock', async () => {
    const r = rec({ routeId: 'held' });
    await recordRoute(dir, r);
    writeFileSync(lock(), '999999');
    await joinOutcome(dir, 'held', { agentActuallyUsed: 'coder', measuredSuccess: true });
    expect(await joinLatestUnresolved(dir, { measuredSuccess: true })).toBeNull();
    expect(readFileSync(file(), 'utf8')).not.toContain('measuredSuccess');
    expect(existsSync(lock())).toBe(true);
  });

  it('breaks a stale lock, joins, and releases the lock', async () => {
    await recordRoute(dir, rec({ routeId: 'stale' }));
    writeFileSync(lock(), '999999');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock(), old, old);
    await joinOutcome(dir, 'stale', { agentActuallyUsed: 'coder', measuredSuccess: true });
    expect(readFileSync(file(), 'utf8')).toContain('"measuredSuccess":true');
    expect(existsSync(lock())).toBe(false);
  });

  it('writes a route recorded while the lock is held with the next locked write', async () => {
    writeFileSync(lock(), '999999');
    await recordRoute(dir, rec({ routeId: 'parked' }));
    expect(existsSync(file())).toBe(false); // only the holder writes the log
    rmSync(lock());
    await recordRoute(dir, rec({ routeId: 'next' }));
    const ids = (await readOutcomes(dir)).map((r) => r.routeId);
    expect(ids).toEqual(['parked', 'next']);
  });

  it('keeps a route recorded while a join is rewriting the file (#864)', async () => {
    await recordRoute(dir, rec({ routeId: 'joined' }));
    const realWrite = promises.writeFile.bind(promises);
    let injected = false;
    const spy = vi.spyOn(promises, 'writeFile').mockImplementation(async (...args) => {
      if (args[0] === file() && !injected) {
        injected = true;
        await recordRoute(dir, rec({ routeId: 'meanwhile' }));
      }
      return realWrite(...args);
    });
    try {
      await joinOutcome(dir, 'joined', { measuredSuccess: true });
    } finally {
      spy.mockRestore();
    }
    expect(injected).toBe(true);
    await joinLatestUnresolved(dir, {}); // the next locked write
    const ids = (await readOutcomes(dir)).map((r) => r.routeId);
    expect(ids).toEqual(['joined', 'meanwhile']);
  });

  it('leaves an old lock alone while its holder is alive', async () => {
    await recordRoute(dir, rec({ routeId: 'a' }));
    writeFileSync(lock(), String(process.ppid));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock(), old, old);
    await joinOutcome(dir, 'a', { measuredSuccess: true });
    expect(readFileSync(file(), 'utf8')).not.toContain('measuredSuccess');
    expect(readFileSync(lock(), 'utf8')).toBe(String(process.ppid));
  });
});
