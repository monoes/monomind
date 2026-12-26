// packages/@monomind/cli/src/orgrt/host-suspend.ts
/**
 * Host suspension. A sleeping computer stops every process, and on wake the
 * overdue timers all fire at once, so the gap looks like a stall. Every
 * watchdog or timeout that judges silence measures it on the awake clock:
 * it stamps what it saw with `awake()` and compares with a later `awake()`.
 *
 * The awake clock is the monotonic clock less the suspensions, so a wall clock
 * set back or forward changes nothing. `process.hrtime` / `performance.now`
 * are libuv's `uv_hrtime`: on Linux CLOCK_MONOTONIC, which stops during a
 * sleep; on macOS `mach_continuous_time`, which runs through it. A heartbeat
 * finds the second kind: a tick more than SUSPEND_THRESHOLD_MS later than
 * scheduled means the host was suspended. A shorter delay (a blocked event
 * loop, a slow machine) is ordinary time. Wall-clock limits a user set (a run
 * deadline, a budget window, a task's block-until time) do not use this.
 */

export const SUSPEND_TICK_MS = 10_000;
export const SUSPEND_THRESHOLD_MS = 60_000;
const MAX_GAPS = 1_000;
/** wallOf() keeps its offset through this much jitter between the two clocks. */
const JITTER_MS = 50;

type Listener = (suspendedMs: number) => void;

export class HostSleep {
  /** Monotonic time that passed while the host was suspended. */
  private slept = 0;
  /** The same suspensions on the wall clock, to date a wall timestamp. */
  private gaps: Array<{ from: number; to: number }> = [];
  private found = 0;
  private last = 0;
  private lastMono = 0;
  private offset = Number.NaN;
  private users = 0;
  private listeners = new Set<Listener>();
  private heartbeat?: ReturnType<typeof setInterval>;

  constructor(
    readonly now: () => number = () => Date.now(),
    private readonly mono: () => number = () => performance.now(),
  ) {}

  /** How many suspensions were found. */
  get count(): number {
    return this.found;
  }

  /** Keeps the heartbeat running until the returned release is called.
   *  `onSuspend` hears each suspension once, synchronously, from the `check`
   *  that finds it. */
  retain(onSuspend?: Listener): () => void {
    if (this.users++ === 0) {
      this.last = this.now();
      this.lastMono = this.mono();
      this.heartbeat = setInterval(() => this.check(), SUSPEND_TICK_MS);
      (this.heartbeat as { unref?: () => void }).unref?.();
    }
    if (onSuspend) this.listeners.add(onSuspend);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.check(); // a release right after a wake still records it
      if (onSuspend) this.listeners.delete(onSuspend);
      if (--this.users === 0) clearInterval(this.heartbeat);
    };
  }

  check(now = this.now()): void {
    const mono = this.mono();
    const ran = mono - this.lastMono;
    const late = ran - SUSPEND_TICK_MS; // a monotonic clock that ran through a sleep
    const unseen = now - this.last - ran; // one that stopped, or a clock set forward
    this.last = now;
    this.lastMono = mono;
    const suspended = Math.max(late, unseen);
    if (this.users === 0 || suspended <= SUSPEND_THRESHOLD_MS) return;
    if (late > SUSPEND_THRESHOLD_MS) this.slept += late;
    this.found++;
    this.gaps.push({ from: now - suspended, to: now });
    if (this.gaps.length > MAX_GAPS) this.gaps.shift();
    for (const listener of this.listeners) {
      try {
        listener(suspended);
      } catch (err) {
        console.error('host-suspended notice failed:', err instanceof Error ? err.message : err);
      }
    }
  }

  /** The time awake so far. Checks first: the caller may be the first thing to
   *  run after a wake. */
  awake(): number {
    this.check();
    return this.mono() - this.slept;
  }

  /** An awake() stamp in wall-clock terms: `now - wallOf(stamp)` is the time
   *  awake since it, whatever the wall clock did in between. */
  wallOf(stamp: number): number {
    const awake = this.awake();
    const offset = this.now() - awake;
    if (!(Math.abs(offset - this.offset) < JITTER_MS)) this.offset = offset;
    return stamp + this.offset;
  }

  /** The awake() stamp of something known only by its wall-clock time (a stored
   *  record). Take it when the record is first seen. */
  stampOf(wall: number): number {
    const awake = this.awake();
    const away = this.gaps.reduce((n, g) => n + Math.max(0, g.to - Math.max(g.from, wall)), 0);
    return awake - Math.max(0, this.now() - wall - away);
  }
}

export const hostSleep = new HostSleep();

export interface AwakeTimer {
  clear(): void;
  unref(): void;
}

/** A setTimeout that does not count the time the host was suspended. */
export function awakeTimeout(fn: () => void, ms: number, host = hostSleep): AwakeTimer {
  const release = host.retain();
  const from = host.awake();
  const before = host.count;
  let timer: ReturnType<typeof setTimeout>;
  let unrefed = false;
  const arm = (wait: number): void => {
    timer = setTimeout(fire, wait);
    if (unrefed) timer.unref?.();
  };
  const fire = (): void => {
    const left = ms - (host.awake() - from);
    // Only a suspension re-arms: without one this is a plain setTimeout.
    if (host.count !== before && left > 0) {
      arm(left);
      return;
    }
    release();
    fn();
  };
  arm(ms);
  return {
    clear: () => {
      clearTimeout(timer);
      release();
    },
    unref: () => {
      unrefed = true;
      timer.unref?.();
    },
  };
}

/** A setInterval for a silence watchdog: the suspension check runs before `fn`. */
export function awakeInterval(fn: () => void, ms: number, host = hostSleep): AwakeTimer {
  const release = host.retain();
  const timer = setInterval(() => {
    host.check();
    fn();
  }, ms);
  return {
    clear: () => {
      clearInterval(timer);
      release();
    },
    unref: () => timer.unref?.(),
  };
}
