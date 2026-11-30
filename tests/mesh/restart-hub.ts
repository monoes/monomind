import { expect, vi } from 'vitest';
import type { MeshHub } from '../../packages/@monomind/cli/src/mesh/hub.js';
import {
  DaemonLockError,
  type DaemonLockHandle,
} from '../../packages/@monomind/cli/src/shared/daemon-lock.js';

/** Far beyond the milliseconds a spawned child needs to reach exec, even on a loaded machine. */
const NAME_FREE_TIMEOUT_MS = 5_000;

/**
 * Stops `hub`, checks that stop() released the lock before resolving, and starts the successor.
 *
 * The lock is a listening socket, and the kernel keeps its name bound until the last descriptor
 * on it is closed. The root suite runs test files as threads of one process, so a child that
 * another thread is spawning holds a copy of the descriptor until it execs (close-on-exec). For
 * those milliseconds the successor is refused although the hub has closed its own descriptor,
 * so exactly that refusal is retried. The real hub process has one thread and cannot hit this.
 */
export async function restartHub<T>(hub: MeshHub, start: () => Promise<T>): Promise<T> {
  const { lock } = hub as unknown as { lock: DaemonLockHandle };
  const release = vi.spyOn(lock, 'release');
  await hub.stop();
  expect(release).toHaveBeenCalledOnce();
  const deadline = Date.now() + NAME_FREE_TIMEOUT_MS;
  for (;;) {
    try {
      return await start();
    } catch (e) {
      const held = e instanceof DaemonLockError && e.code === 'HELD';
      if (!held || Date.now() >= deadline) throw e;
      await new Promise((r) => setTimeout(r, 5));
    }
  }
}
