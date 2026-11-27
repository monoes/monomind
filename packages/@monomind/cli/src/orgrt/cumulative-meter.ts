// packages/@monomind/cli/src/orgrt/cumulative-meter.ts
import type { TokenUsage } from './policy.js';

/** Turns a runner's running per-session counters (the Claude SDK's
 *  `total_cost_usd` and `modelUsage`; a run()'s own cost sum on the other
 *  runtimes) into per-result deltas, so each spend reaches a budget once.
 *
 *  The running total lives in the runner PROCESS (or run()), and a resumed
 *  session runs in a new one. Claude Code starts it from the totals the
 *  session's transcript recorded (`cost-state`); every other runner starts from
 *  zero. Values are compared within a process; the first report of a new one is
 *  compared with what it started from and what was already counted:
 *
 *  - what it started from is known (`started`): everything above it is new, and
 *    so is any of it that was never counted — min(started, counted) is
 *    subtracted. A report below `started` means nothing was restored: all new.
 *    Counting a resumed total again double counted it (#863).
 *  - unknown (no readable transcript): every field at least as high as what was
 *    counted means the total was carried over (count the increase); anything
 *    lower means it restarted (count it all). Deltas keyed by session id alone
 *    turned a restart into max(0, small - previous) = 0 (2.16.0 release run).
 *
 *  Within one process a dip is a provider-side correction and floors at 0. */
export class CumulativeMeter<T extends { [K in keyof T]: number }> {
  /** Counted per session, as of the last process. */
  private carried: Map<string, T>;
  /** The current process's last report. */
  private live = new Map<string, T>();
  /** Added to a budget since the last report (a turn still without its result). */
  private unreported = new Map<string, T>();

  /** `counted`: a snapshot() of an earlier meter. `untracked`: spend of sessions
   *  it does not list is in the budget too (a checkpoint written before #863). */
  constructor(
    counted: Record<string, T> = {},
    private readonly untracked = false,
  ) {
    this.carried = new Map(Object.entries(counted));
  }

  /** Call when a new runner process starts reporting. */
  newProcess(): void {
    this.carried = new Map(Object.entries(this.snapshot()));
    this.live.clear();
    this.unreported.clear();
  }

  delta(sid: string, now: T, started?: T): T {
    const prev = this.live.get(sid);
    // An opening all-zero report is no total (the runner's refusal to start a
    // query with no budget left): it must not replace what was counted.
    if (!prev && Object.values(now).every((n) => n === 0)) return now;
    this.live.set(sid, now);
    this.unreported.delete(sid);
    if (prev) return diff(now, prev);
    const counted = this.carried.get(sid);
    const from = started ?? counted;
    if (!from || !atLeast(now, from)) return now;
    if (!started) return diff(now, from);
    if (counted) return diff(now, combine(started, counted, Math.min));
    return this.untracked ? diff(now, started) : now;
  }

  /** `part` went to the budget ahead of the report that will include it. */
  add(sid: string, part: T): void {
    const sum = this.unreported.get(sid);
    this.unreported.set(sid, sum ? plus(sum, part) : part);
  }

  /** What has been counted per session, to persist next to the budget it is in. */
  snapshot(): Record<string, T> {
    const out = new Map([...this.carried, ...this.live]);
    for (const [sid, part] of this.unreported) {
      const base = out.get(sid);
      // Untracked and unlisted: delta() already excludes everything it started from.
      if (base || !this.untracked) out.set(sid, base ? plus(base, part) : part);
    }
    return Object.fromEntries(out);
  }
}

function combine<T extends { [K in keyof T]: number }>(
  a: T,
  b: T,
  op: (x: number, y: number) => number,
): T {
  const out = { ...a };
  for (const k of Object.keys(a) as (keyof T)[]) out[k] = op(a[k], b[k]) as T[keyof T];
  return out;
}

const plus = <T extends { [K in keyof T]: number }>(a: T, b: T): T =>
  combine(a, b, (x, y) => x + y);

const diff = <T extends { [K in keyof T]: number }>(now: T, prev: T): T =>
  combine(now, prev, (a, b) => Math.max(0, a - b));

const atLeast = <T extends { [K in keyof T]: number }>(now: T, floor: T): boolean =>
  (Object.keys(now) as (keyof T)[]).every((k) => now[k] >= floor[k]);

/** A role's SessionTotals as its checkpoint holds them (#863). */
export interface SessionTotalsSnapshot {
  cost: Record<string, { usd: number }>;
  tokens: Record<string, TokenUsage>;
  /** Descends from a checkpoint without totals: unlisted sessions count as counted. */
  untracked?: boolean;
}

/** What one role's budgets already hold of each model session's running totals.
 *  It outlives the role's processes, incarnations and (in the checkpoint) the
 *  daemon, exactly as the spend it describes does. */
export class SessionTotals {
  readonly cost: CumulativeMeter<{ usd: number }>;
  readonly tokens: CumulativeMeter<TokenUsage>;
  private readonly untracked: boolean;

  constructor(saved?: SessionTotalsSnapshot) {
    this.untracked = saved?.untracked === true;
    this.cost = new CumulativeMeter(saved?.cost, this.untracked);
    this.tokens = new CumulativeMeter(saved?.tokens, this.untracked);
  }

  snapshot(): SessionTotalsSnapshot {
    return {
      cost: this.cost.snapshot(),
      tokens: this.tokens.snapshot(),
      ...(this.untracked ? { untracked: true } : {}),
    };
  }
}

/** The role's totals for this run, created from its checkpoint on first use.
 *  A checkpoint without them predates #863: its usage already holds the spend. */
export function roleSessionTotals(
  running: { sessionTotals?: Map<string, SessionTotals> },
  roleId: string,
  checkpoint?: { sessionTotals?: SessionTotalsSnapshot },
): SessionTotals {
  running.sessionTotals ??= new Map();
  let totals = running.sessionTotals.get(roleId);
  if (!totals) {
    totals = new SessionTotals(
      checkpoint
        ? (checkpoint.sessionTotals ?? { cost: {}, tokens: {}, untracked: true })
        : undefined,
    );
    running.sessionTotals.set(roleId, totals);
  }
  return totals;
}
