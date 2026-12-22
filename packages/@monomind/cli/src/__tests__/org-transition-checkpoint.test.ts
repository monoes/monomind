/**
 * Opportunity 8 (3): OrgCheckpoint is written atomically, debounced 500 ms,
 * on every TaskDag state transition rather than waiting for the 60 s timer.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHECKPOINT_DEBOUNCE_MS,
  startTransitionCheckpoint,
} from '../orgrt/checkpoint-debounced.js';
import type { OrgDaemon } from '../orgrt/daemon.js';
import type { RunningOrg } from '../orgrt/daemon-types.js';
import { persistState } from '../orgrt/org-state-file.js';
import { TaskDag } from '../orgrt/task-dag.js';
import { projectOrgsDir } from '../orgrt/types.js';

const cleanups: Array<() => void> = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function setup(write = vi.fn()) {
  const dag = new TaskDag();
  const running = { run: 'run-1', taskDag: dag } as unknown as RunningOrg;
  const daemon = {
    orgs: new Map([['o', running]]),
    stopping: new Map(),
  } as unknown as OrgDaemon;
  const cancel = startTransitionCheckpoint(daemon, 'o', running, CHECKPOINT_DEBOUNCE_MS, write);
  return { dag, daemon, running, write, cancel };
}

describe('TaskDag.onTransition', () => {
  it('emits on every mutating state transition and supports unsubscribe', () => {
    const dag = new TaskDag();
    const ops: string[] = [];
    const unsub = dag.onTransition((e) => ops.push(e.op));

    const t1 = dag.add('first', 'dev');
    const t2 = dag.add('second', 'dev', [t1.id]);
    dag.markRunning(t1.id);
    dag.block(t1.id, Date.now() + 60_000, 'waiting');
    dag.unblockExpired(Date.now() + 120_000);
    dag.requeue(t1.id);
    dag.holdForAssignee(t1.id, 'budget');
    dag.releaseAssigneeHold(t1.id);
    dag.complete(t1.id, 'done');
    const children = dag.split(t2.id, [
      { title: 'a', assignee: 'dev' },
      { title: 'b', assignee: 'dev' },
    ]);
    dag.merge(children[0].id, children[1].id);
    dag.cancel(children[1].id, 'nope');
    const t3 = dag.add('third', 'dev');
    dag.fail(t3.id, 'boom');

    expect(ops).toEqual([
      'add',
      'add',
      'markRunning',
      'block',
      'unblockExpired',
      'requeue',
      'holdForAssignee',
      'releaseAssigneeHold',
      'complete',
      'split',
      'merge',
      'cancel',
      'add',
      'fail',
    ]);

    unsub();
    dag.add('after-unsub', 'dev');
    expect(ops).toHaveLength(14);
  });

  it('does not emit on no-op transitions or throwing mutations', () => {
    const dag = new TaskDag();
    const ops: string[] = [];
    dag.onTransition((e) => ops.push(e.op));

    const t1 = dag.add('first', 'dev');
    ops.length = 0;

    // No-ops
    dag.requeue(t1.id); // not running
    dag.releaseAssigneeHold(t1.id); // not held
    dag.unblockExpired(Date.now() + 1000); // nothing blocked
    expect(() => dag.add('bad', 'dev', ['missing'])).toThrow();
    expect(ops).toEqual([]);
  });
});

describe('startTransitionCheckpoint', () => {
  it('defaults to 500 ms debounce and coalesces rapid TaskDag transitions into one atomic write', () => {
    expect(CHECKPOINT_DEBOUNCE_MS).toBe(500);
    const { dag, daemon, running, write, cancel } = setup();

    const t1 = dag.add('task one', 'dev');
    vi.advanceTimersByTime(300);
    expect(write).not.toHaveBeenCalled();

    dag.markRunning(t1.id);
    vi.advanceTimersByTime(300);
    expect(write).not.toHaveBeenCalled();

    dag.complete(t1.id, 'ok');
    vi.advanceTimersByTime(499);
    expect(write).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(daemon, 'o', 'running', 'run-1', running);
    cancel();
  });

  it('writes nothing if cancelled, stopping, stopped, or replaced before debounce fires', () => {
    const { dag, daemon, write, cancel } = setup();

    dag.add('task', 'dev');
    (daemon.stopping as Map<string, Promise<void>>).set('o', Promise.resolve());
    vi.advanceTimersByTime(500);
    expect(write).not.toHaveBeenCalled();

    (daemon.stopping as Map<string, Promise<void>>).delete('o');
    dag.add('task2', 'dev');
    cancel();
    vi.advanceTimersByTime(500);
    expect(write).not.toHaveBeenCalled();
  });

  it('writes a valid OrgCheckpoint atomically to runtime.json with updated tasks', () => {
    const root = mkdtempSync(join(tmpdir(), 'transition-ckpt-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const dag = new TaskDag();
    const running = {
      run: 'run-atomic',
      def: { name: 'o', roles: [] },
      agents: new Map(),
      taskDag: dag,
    } as unknown as RunningOrg;
    const daemon = {
      root,
      orgs: new Map([['o', running]]),
      stopping: new Map(),
      abandoned: new Map(),
      memoryErrors: new Map(),
    } as unknown as OrgDaemon;

    const cancel = startTransitionCheckpoint(
      daemon,
      'o',
      running,
      CHECKPOINT_DEBOUNCE_MS,
      persistState,
    );
    const t = dag.add('ship it', 'dev');
    dag.markRunning(t.id);
    dag.complete(t.id, 'shipped');
    vi.advanceTimersByTime(500);
    cancel();

    const rtPath = join(projectOrgsDir(root), 'o', 'runtime.json');
    expect(existsSync(rtPath)).toBe(true);
    const saved = JSON.parse(readFileSync(rtPath, 'utf8'));
    expect(saved.status).toBe('running');
    expect(saved.checkpoint.tasks).toHaveLength(1);
    expect(saved.checkpoint.tasks[0]).toMatchObject({
      id: t.id,
      status: 'done',
      result: 'shipped',
    });
  });
});
