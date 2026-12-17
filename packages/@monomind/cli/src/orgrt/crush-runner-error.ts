// packages/@monomind/cli/src/orgrt/crush-runner-error.ts
// Split out of crush-runner.ts (file-size) — the turn outcome, the turn
// timeouts and the turn-failure error builder.
import { classifyStderr } from './kimicode-runner.js';

export const TURN_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** Distinct from TURN_TIMEOUT_MS: catches a hung first-run interactive prompt
 *  (trust/telemetry gate) fast instead of waiting out the full turn timeout.
 *  Fires only if the process has produced ZERO stdout by this point — any
 *  output at all disarms it, since a slow model response is not a hang. */
export const STARTUP_GRACE_MS = 45_000;

export interface TurnOutcome {
  /** Full raw stdout (fences intact, trimmed) — used for end-of-turn fence
   *  parsing once the turn completes. */
  rawText: string;
  exitCode: number;
  stderrTail: string;
  timedOut: boolean;
  /** True when the process was killed by STARTUP_GRACE_MS with no output —
   *  likely stuck on a first-run interactive prompt headless mode can't answer. */
  hangSuspected: boolean;
}

/** Build the actionable error for a failed crush turn. */
export function turnError(outcome: TurnOutcome, round: number): Error {
  if (outcome.timedOut) {
    return new Error(
      `CrushAgentRunner: crush run failed (exit ${outcome.exitCode}) — killed after exceeding the ${TURN_TIMEOUT_MS / 3_600_000}h turn timeout` +
        (outcome.stderrTail ? `\nstderr: ${outcome.stderrTail.slice(-500)}` : ''),
    );
  }
  // Fatal provider errors (auth/permission/quota — classified from stderr):
  // report what actually happened, and tag the error so the daemon does NOT
  // restart into the same guaranteed failure (a restart on quota exhaustion
  // can only hang or fail again).
  const cls = classifyStderr(outcome.stderrTail);
  if (cls.fatal) {
    const err = new Error(
      `CrushAgentRunner: FATAL provider error (${cls.label}) on turn ${round} — not retrying.` +
        (outcome.stderrTail ? ` stderr: ${outcome.stderrTail.slice(-500)}` : ''),
    );
    (err as Error & { fatal?: boolean }).fatal = true;
    return err;
  }
  return new Error(
    `CrushAgentRunner: crush run failed (exit ${outcome.exitCode})` +
      (outcome.stderrTail ? `\nstderr: ${outcome.stderrTail.slice(-500)}` : ''),
  );
}
