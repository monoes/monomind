/** The suspension monitor itself, on a wall and a monotonic clock the test
 *  moves: macOS's monotonic clock runs through a sleep, Linux's stops. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnreadWatch, type UnreadVersion } from '../../src/orgrt/documents/unread-watch.js';
import { awakeTimeout, HostSleep } from '../../src/orgrt/host-suspend.js';
import { advanceHold, type HoldTrack } from '../../src/orgrt/idle-deadline.js';

let now = 0;
let mono = 0;
let host: HostSleep;
let heard: number[];
let release: () => void;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  now = 1_000_000;
  mono = 5_000;
  host = new HostSleep(
    () => now,
    () => mono,
  );
  heard = [];
  release = host.retain((ms) => heard.push(ms));
});
afterEach(() => {
  release();
  vi.useRealTimers();
});

/** Time passes on both clocks: awake, or asleep on macOS. */
const pass = (ms: number) => {
  now += ms;
  mono += ms;
};
/** The next check comes `ms` after the previous one. */
const tick = (ms: number) => {
  pass(ms);
  host.check();
};
/** Time awake since a stamp. */
const since = (stamp: number) => now - host.wallOf(stamp);

describe('HostSleep', () => {
  it('a tick up to 60 s late is ordinary time', () => {
    const t0 = host.awake();
    tick(10_000);
    tick(70_000);
    expect(heard).toEqual([]);
    expect(since(t0)).toBe(80_000);
  });

  it('a tick more than 60 s late is a suspension, reported once with its length', () => {
    const t0 = host.awake();
    tick(10_000);
    tick(910_000);
    tick(10_000);
    expect(heard).toEqual([900_000]);
    expect(since(t0)).toBe(30_000);
  });

  it('a sleep the monotonic clock did not see is reported and never counted', () => {
    const t0 = host.awake();
    now += 900_000; // Linux: CLOCK_MONOTONIC stops
    tick(10_000);
    expect(heard).toEqual([900_000]);
    expect(since(t0)).toBe(10_000);
  });

  it('repeated dark wakes add up, and only for what came before them', () => {
    const t0 = host.awake();
    for (let i = 0; i < 3; i++) tick(310_000);
    const t1 = host.awake();
    tick(310_000);
    expect(heard).toHaveLength(4);
    expect(since(t0)).toBe(40_000);
    expect(since(t1)).toBe(10_000);
    expect(since(host.awake())).toBe(0);
  });

  it('a caller that runs first after a wake finds the sleep itself', () => {
    const t0 = host.awake();
    pass(910_000);
    expect(since(t0)).toBe(10_000);
    expect(heard).toEqual([900_000]);
  });

  it('a clock set back or forward changes no elapsed time', () => {
    const t0 = host.awake();
    tick(910_000); // asleep on macOS
    now -= 100;
    expect(since(t0)).toBe(10_000);
    now -= 1_200_000;
    tick(10_000);
    expect(since(t0)).toBe(20_000);
    now += 3_600_000;
    tick(10_000);
    expect(since(t0)).toBe(30_000);
    tick(910_000);
    now -= 500;
    expect(since(t0)).toBe(40_000);
  });

  it('a stored wall time is dated on the awake clock, less the sleeps since', () => {
    const written = now;
    tick(910_000);
    pass(20_000);
    expect(since(host.stampOf(written))).toBe(30_000);
  });

  it('records nothing while nothing is watching', () => {
    release();
    const t0 = host.awake();
    pass(3_600_000);
    release = host.retain((ms) => heard.push(ms));
    host.check();
    expect(heard).toEqual([]);
    expect(since(t0)).toBe(3_600_000);
  });

  it('awakeTimeout runs for its full time awake, whichever timer fires first after a wake', () => {
    const fired = vi.fn();
    awakeTimeout(fired, 45_000, host);
    pass(900_000);
    vi.advanceTimersByTime(10_000); // the heartbeat finds the sleep
    pass(10_000);
    vi.advanceTimersByTime(35_000); // the timer comes due, barely 30 s awake
    expect(fired).not.toHaveBeenCalled();
    pass(45_000);
    vi.advanceTimersByTime(45_000);
    expect(fired).toHaveBeenCalledTimes(1);
  });

  it('awakeTimeout without a suspension is a plain setTimeout', () => {
    const fired = vi.fn();
    awakeTimeout(fired, 45_000, host);
    vi.advanceTimersByTime(45_000);
    expect(fired).toHaveBeenCalledTimes(1);
  });

  it('a hold on a person does not run out while the host sleeps', () => {
    const hold = (prev: HoldTrack | null) =>
      advanceHold(
        prev,
        'pending-question',
        now,
        3_600_000,
        (t) => host.wallOf(t),
        host.awake(),
      );
    const first = hold(null);
    tick(7_200_000);
    expect(hold(first.track).hold).not.toBeNull();
    for (let i = 0; i < 360; i++) tick(10_000);
    expect(hold(first.track).expired).toBe('pending-question');
  });

  it('an unread document does not age, and no reminder is due, while the host sleeps', () => {
    const watch = new UnreadWatch(300_000, (t) => host.wallOf(t));
    const version: UnreadVersion = {
      doc: 'd',
      version: 1,
      type: 't',
      producer: 'p',
      open: true,
      deciders: [
        {
          role: 'r',
          lead: 'boss',
          notice: 'delivered',
          failures: 0,
          since: host.stampOf(now),
          done: false,
        },
      ],
    };
    tick(7_200_000);
    expect(watch.tick([version], now, false, host.awake())).toEqual([]);
    for (let i = 0; i < 30; i++) tick(10_000);
    expect(watch.tick([version], now, false, host.awake())).toHaveLength(1);
    tick(7_200_000); // past the reminder gap on the wall clock
    expect(watch.tick([version], now, false, host.awake())).toEqual([]);
  });
});
