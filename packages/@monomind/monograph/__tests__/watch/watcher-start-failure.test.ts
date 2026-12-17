import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { FSWatcher } from 'chokidar';
import { MonographWatcher } from '../../src/watch/watcher.js';

/** A fake chokidar watcher that errors (EMFILE) or becomes ready on the next tick. */
function fake(fail: boolean): FSWatcher {
  const w = new EventEmitter() as unknown as FSWatcher & { close: () => Promise<void> };
  w.close = vi.fn(async () => {});
  setImmediate(() => {
    if (fail) {
      const e = Object.assign(new Error('EMFILE: too many open files, watch'), { code: 'EMFILE' });
      w.emit('error', e);
    } else w.emit('ready');
  });
  return w;
}

describe('MonographWatcher start failure (#931)', () => {
  it('falls back to polling and warns when fs.watch is refused', async () => {
    const calls: boolean[] = [];
    const watchFn = vi.fn((_p: string, o: { usePolling?: boolean }) => {
      calls.push(Boolean(o.usePolling));
      return fake(!o.usePolling);
    });
    const watcher = new MonographWatcher('/nonexistent/watch-root', { watchFn });
    const warns: string[] = [];
    watcher.on('monograph:warn', (m: string) => warns.push(m));
    await watcher.start();
    expect(calls).toEqual([false, true]);
    expect(warns[0]).toMatch(/sandbox/);
    expect(warns[0]).toMatch(/polling/);
    await watcher.stop();
  });

  it('rejects with an actionable message when polling fails too', async () => {
    const watcher = new MonographWatcher('/nonexistent/watch-root', { watchFn: () => fake(true) });
    await expect(watcher.start()).rejects.toThrow(/Cannot watch .*not permitted|sandbox denies/s);
  });
});
