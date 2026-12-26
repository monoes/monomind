/** The sleep inhibitor an org run holds: command, lifetime, and when it stays off. */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { KeepAwake, type KeepAwakeDeps } from '../../src/orgrt/keep-awake.js';

function setup(over: Partial<KeepAwakeDeps> = {}) {
  const children: Array<EventEmitter & { pid: number; unref(): void }> = [];
  const spawn = vi.fn((..._args: unknown[]) => {
    const child = Object.assign(new EventEmitter(), { pid: 4000 + children.length, unref() {} });
    children.push(child);
    return child as any;
  });
  const kill = vi.fn();
  const log = vi.fn();
  const deps: KeepAwakeDeps = {
    platform: 'darwin',
    env: {},
    pid: 123,
    exists: () => true,
    spawn: spawn as any,
    kill,
    log,
    ...over,
  };
  return { keeper: new KeepAwake(deps), children, spawn, kill, log };
}

describe('KeepAwake', () => {
  it('macOS: caffeinate by absolute path, tied to this process', () => {
    const { keeper, spawn } = setup();
    keeper.hold();
    expect(spawn).toHaveBeenCalledWith(
      '/usr/bin/caffeinate',
      ['-is', '-w', '123'],
      expect.objectContaining({ stdio: 'ignore' }),
    );
  });

  it('Linux: systemd-inhibit around a wait on this process, absolute paths, fixed PATH', () => {
    const { keeper, spawn } = setup({ platform: 'linux', env: { PATH: '/role/bin' } });
    keeper.hold();
    const [bin, args, opts] = spawn.mock.calls[0] as [string, string[], { env: unknown }];
    expect(bin).toBe('/usr/bin/systemd-inhibit');
    expect(args).toContain('--what=sleep:idle');
    expect(args.slice(-4)).toEqual(['/usr/bin/tail', '--pid=123', '-f', '/dev/null']);
    expect(opts.env).toEqual({ PATH: '/usr/bin:/bin' });
  });

  it('starts nothing on Windows, without systemd, when turned off, or under tests', () => {
    for (const over of [
      { platform: 'win32' as const },
      { platform: 'linux' as const, exists: () => false },
      { env: { MONOMIND_KEEP_AWAKE: '0' } },
      { env: { MONOMIND_KEEP_AWAKE: 'off' } },
      { env: { VITEST: 'true' } },
      { env: { NODE_ENV: 'test' } },
    ]) {
      const { keeper, spawn } = setup(over);
      keeper.hold()();
      expect(spawn, JSON.stringify(over)).not.toHaveBeenCalled();
    }
  });

  it('one inhibitor for all runs, ended when the last one releases', () => {
    const { keeper, spawn, kill } = setup();
    const a = keeper.hold();
    const b = keeper.hold();
    expect(spawn).toHaveBeenCalledTimes(1);
    a();
    a(); // a second release of the same run is nothing
    expect(kill).not.toHaveBeenCalled();
    b();
    expect(kill).toHaveBeenCalledWith(4000);
    keeper.hold();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('a failure to start is one log line', () => {
    const thrown = setup({
      spawn: (() => {
        throw new Error('nope');
      }) as any,
    });
    expect(() => thrown.keeper.hold()()).not.toThrow();
    expect(thrown.log).toHaveBeenCalledTimes(1);

    const asyncError = setup();
    const release = asyncError.keeper.hold();
    asyncError.children[0].emit('error', new Error('ENOENT'));
    asyncError.children[0].emit('exit', 1);
    release();
    expect(asyncError.log).toHaveBeenCalledTimes(1);
  });
});
