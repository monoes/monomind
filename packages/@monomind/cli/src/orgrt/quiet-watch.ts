// packages/@monomind/cli/src/orgrt/quiet-watch.ts
/**
 * Waiting for another process's heartbeat across a host sleep. A watcher cannot
 * know that the computer slept, so an old stamp proves nothing: it has to see no
 * new beat during a grace it spends awake itself. Used by the release lock and
 * the `org serve` lock.
 */
const STEP_MS = 1_000;
/** A step this much longer than asked means the watcher itself was suspended. */
const SLEPT_MS = 5_000;

/** True when `beats()` did not change during a whole grace that this process was
 *  awake for. It counts steps, not clock time, and starts over after a sleep. */
export async function stayedQuiet(beats: () => string, graceMs: number): Promise<boolean> {
  const seen = beats();
  for (let step = 0; step < graceMs / STEP_MS; ) {
    const before = Date.now();
    await new Promise((resolve) => setTimeout(resolve, STEP_MS));
    if (beats() !== seen) return false;
    step = Date.now() - before > STEP_MS + SLEPT_MS ? 0 : step + 1;
  }
  return true;
}
