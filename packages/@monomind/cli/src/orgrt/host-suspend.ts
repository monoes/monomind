// packages/@monomind/cli/src/orgrt/host-suspend.ts
/**
 * Host suspension. A sleeping computer stops every process, and on wake the
 * overdue timers all fire at once, so the gap looks like a stall. Every
 * watchdog or timeout that judges silence calls `check()` before it acts (any
 * of them may be first after a wake) and measures silence from `shift(since)`,
 * which leaves the suspended time out.
 *
 * Detection is a heartbeat: a tick more than SUSPEND_THRESHOLD_MS later than
 * scheduled means the host was suspended. A shorter delay (a blocked event
 * loop, a slow machine) is ordinary time. Wall-clock limits a user set (a run
 * deadline, a budget window, a task's block-until time) do not use this.
 */

export const SUSPEND_TICK_MS = 10_000;
export const SUSPEND_THRESHOLD_MS = 60_000;
const MAX_GAPS = 1_000;

type Listener = (suspendedMs: number) => void;

export class HostSleep {
  private gaps: Array<{ from: number; to: number }> = [];
  private last = 0;
  private users = 0;
  private listeners = new Set<Listener>();
  private heartbeat?: ReturnType<typeof setInterval>;

  constructor(readonly now: () => number = () => Date.now()) {}

  /** Keeps the heartbeat running until the returned release is called.
   *  `onSuspend` hears each suspension once, synchronously, from the `check`
   *  that finds it. */
  retain(onSuspend?: Listener): () => void {
    if (this.users++ === 0) {
      this.seen(this.now());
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
    const late = now - this.last - SUSPEND_TICK_MS;
    this.seen(now);
    if (this.users === 0 || late <= SUSPEND_THRESHOLD_MS) return;
    this.gaps.push({ from: now - late, to: now });
    if (this.gaps.length > MAX_GAPS) this.gaps.shift();
    for (const listener of this.listeners) {
      try {
        listener(late);
      } catch (err) {
        console.error('host-suspended notice failed:', err instanceof Error ? err.message : err);
      }
    }
  }

  private seen(now: number): void {
    // The clock was set back: a suspension recorded "ahead" of it must not count.
    if (now < this.last) this.gaps = this.gaps.filter((g) => g.to <= now);
    this.last = now;
  }

  /** `since` moved forward by the time the host was suspended after it. Checks
   *  first: the caller may be the first thing to run after a wake. */
  shift(since: number): number {
    this.check();
    return this.gaps.reduce((t, g) => t + Math.max(0, g.to - Math.max(g.from, since)), since);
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
  const from = host.now();
  let timer: ReturnType<typeof setTimeout>;
  let unrefed = false;
  const arm = (wait: number): void => {
    timer = setTimeout(fire, wait);
    if (unrefed) timer.unref?.();
  };
  const fire = (): void => {
    const now = host.now();
    host.check(now);
    const slept = host.shift(from) - from;
    const left = ms - (now - from - slept);
    // Only a suspension re-arms: without one this is a plain setTimeout.
    if (slept > 0 && left > 0) {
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
