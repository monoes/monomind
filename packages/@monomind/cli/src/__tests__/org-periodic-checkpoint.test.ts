/**
 * The running org's checkpoint is rewritten every interval, so a hard kill
 * loses at most that much task progress. A tick after the org stopped (or was
 * replaced by a new run) writes nothing: a late 'running' record would outlive
 * the stop and make the org look alive.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgDaemon } from '../orgrt/daemon.js';
import type { RunningOrg } from '../orgrt/daemon-types.js';
import { startPeriodicCheckpoint } from '../orgrt/org-state-file.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup() {
  const running = { run: 'run-1' } as unknown as RunningOrg;
  const daemon = {
    orgs: new Map([['o', running]]),
    stopping: new Map(),
  } as unknown as OrgDaemon;
  const write = vi.fn();
  const cancel = startPeriodicCheckpoint(daemon, 'o', running, 1000, write);
  return { daemon, running, write, cancel };
}

describe('startPeriodicCheckpoint', () => {
  it('writes the running state every interval', () => {
    const { daemon, running, write, cancel } = setup();
    vi.advanceTimersByTime(2500);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledWith(daemon, 'o', 'running', 'run-1', running);
    cancel();
  });

  it('writes nothing once the org is stopping, stopped or replaced', () => {
    const { daemon, write, cancel } = setup();
    (daemon.stopping as Map<string, Promise<void>>).set('o', Promise.resolve());
    vi.advanceTimersByTime(1000);
    (daemon.stopping as Map<string, Promise<void>>).delete('o');
    (daemon.orgs as Map<string, RunningOrg>).set('o', { run: 'run-2' } as unknown as RunningOrg);
    vi.advanceTimersByTime(1000);
    (daemon.orgs as Map<string, RunningOrg>).delete('o');
    vi.advanceTimersByTime(1000);
    expect(write).not.toHaveBeenCalled();
    cancel();
  });

  it('stops when cancelled, and survives a failing write', () => {
    const { write, cancel } = setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    write.mockImplementation(() => {
      throw new Error('ENOSPC');
    });
    vi.advanceTimersByTime(3000);
    expect(write).toHaveBeenCalledTimes(3);
    expect(err).toHaveBeenCalledTimes(1);
    cancel();
    vi.advanceTimersByTime(3000);
    expect(write).toHaveBeenCalledTimes(3);
    err.mockRestore();
  });
});
