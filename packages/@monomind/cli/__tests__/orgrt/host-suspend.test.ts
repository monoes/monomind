/** The suspension monitor itself, on a clock the test moves. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnreadWatch, type UnreadVersion } from '../../src/orgrt/documents/unread-watch.js';
import { awakeTimeout, HostSleep } from '../../src/orgrt/host-suspend.js';
import { advanceHold } from '../../src/orgrt/idle-deadline.js';

let now = 0;
let host: HostSleep;
let heard: number[];
let release: () => void;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  now = 1_000_000;
  host = new HostSleep(() => now);
  heard = [];
  release = host.retain((ms) => heard.push(ms));
});
afterEach(() => {
  release();
  vi.useRealTimers();
});

/** The next check comes `ms` after the previous one. */
const tick = (ms: number) => {
  now += ms;
  host.check();
};

describe('HostSleep', () => {
  it('a tick up to 60 s late is ordinary time', () => {
    const t0 = now;
    tick(10_000);
    tick(70_000);
    expect(heard).toEqual([]);
    expect(host.shift(t0)).toBe(t0);
  });

  it('a tick more than 60 s late is a suspension, reported once with its length', () => {
    const t0 = now;
    tick(10_000);
    tick(910_000);
    tick(10_000);
    expect(heard).toEqual([900_000]);
    expect(now - host.shift(t0)).toBe(30_000);
  });

  it('repeated dark wakes add up, and only for what came before them', () => {
    const t0 = now;
    for (let i = 0; i < 3; i++) tick(310_000);
    const t1 = now;
    tick(310_000);
    expect(heard).toHaveLength(4);
    expect(now - host.shift(t0)).toBe(40_000);
    expect(now - host.shift(t1)).toBe(10_000);
    expect(host.shift(now)).toBe(now);
  });

  it('shift() finds a sleep itself, so a caller that runs first after a wake is right', () => {
    const t0 = now;
    now += 910_000;
    expect(now - host.shift(t0)).toBe(10_000);
    expect(heard).toEqual([900_000]);
  });

  it('a clock set back forgets what now lies ahead of it', () => {
    tick(910_000);
    now = 500_000;
    host.check();
    expect(host.shift(400_000)).toBe(400_000);
  });

  it('records nothing while nothing is watching', () => {
    release();
    const t0 = now;
    now += 3_600_000;
    release = host.retain((ms) => heard.push(ms));
    host.check();
    expect(heard).toEqual([]);
    expect(host.shift(t0)).toBe(t0);
  });

  it('awakeTimeout runs for its full time awake, whichever timer fires first after a wake', () => {
    const fired = vi.fn();
    awakeTimeout(fired, 45_000, host);
    now += 900_000;
    vi.advanceTimersByTime(10_000); // the heartbeat finds the sleep
    now += 10_000;
    vi.advanceTimersByTime(35_000); // the timer comes due, barely 30 s awake
    expect(fired).not.toHaveBeenCalled();
    now += 45_000;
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
    const shift = (t: number) => host.shift(t);
    const first = advanceHold(null, 'pending-question', now, 3_600_000, shift);
    tick(7_200_000);
    expect(advanceHold(first.track, 'pending-question', now, 3_600_000, shift).hold).not.toBeNull();
    for (let i = 0; i < 360; i++) tick(10_000);
    expect(advanceHold(first.track, 'pending-question', now, 3_600_000, shift).expired).toBe(
      'pending-question',
    );
  });

  it('an unread document does not age, and no reminder is due, while the host sleeps', () => {
    const watch = new UnreadWatch(300_000, (t) => host.shift(t));
    const version: UnreadVersion = {
      doc: 'd',
      version: 1,
      type: 't',
      producer: 'p',
      open: true,
      deciders: [
        { role: 'r', lead: 'boss', notice: 'delivered', failures: 0, since: now, done: false },
      ],
    };
    tick(7_200_000);
    expect(watch.tick([version], now, false)).toEqual([]);
    for (let i = 0; i < 30; i++) tick(10_000);
    expect(watch.tick([version], now, false)).toHaveLength(1);
    tick(7_200_000); // past the reminder gap on the wall clock
    expect(watch.tick([version], now, false)).toEqual([]);
  });
});
