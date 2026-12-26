// packages/@monomind/cli/src/orgrt/antigravity-runner-helpers.ts
// Split out of antigravity-runner-stream.ts — fence-boundary-aware streaming
// cursor (computeSafeChunk), turn-failure error builder (turnError), and
// the agy command line, and shared timeout constants.

import { readCatalog } from '../latest-models.js';
import type { AgentRunArgs } from './agent-runner.js';
import { AGY_HOME_ENV } from './agy-home.js';
import { isConfinedAgyRun } from './antigravity-runner-confined.js';
import type { TurnOutcome } from './antigravity-runner-types.js';
import type { OrgEffortLevel } from './cost-tier.js';
import { classifyStderr } from './kimicode-runner.js';
import { omitAnthropicManagedKeys } from './provider.js';

export const TURN_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours, matching kimi/codex runners
/** #948: grace after `result` event for agy to exit cleanly before SIGTERM. */
export const POST_RESULT_GRACE_MS = 2_000;
/** #948: grace between SIGTERM and SIGKILL (shorter than agent-exec's 5s grace). */
export const KILL_GRACE_MS = 2_000;
/** #948: fail early if no `result` and no events arrive after the last step finished. */
export const POST_STEP_IDLE_MS = 300_000;

/** Conservative baseline mapping for `agy --effort`. Effort tiers are per-model:
 *  `none` and `xhigh` are accepted by `agy` only on models that publish those
 *  variants, so models without them fall back to `low` / `high`. */
export const AGY_EFFORT: Record<OrgEffortLevel, string> = {
  off: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'max',
};

const EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/;
/** Antigravity model families documented to offer an `xhigh` variant. */
const KNOWN_XHIGH_FAMILY_RE = /^gemini-(?:\d+(?:\.\d+)?-)?(?:neon|helium|hydrogen)$/;

/**
 * Resolve the `--effort` value to pass to `agy` for a given model.
 * Passes `none` (for `off`) or `xhigh` only when that model offers the tier —
 * checked first against the cached `agy models` catalog (when that model family
 * is present there), then against the model slug itself and known xhigh families.
 * Otherwise falls back to `low` / `high` so `agy` never rejects the turn.
 */
export function resolveAgyEffort(
  effort: OrgEffortLevel,
  model?: string,
  catalogIds?: readonly string[],
): string {
  if (effort !== 'off' && effort !== 'xhigh') return AGY_EFFORT[effort];
  const desired = effort === 'off' ? 'none' : 'xhigh';
  const fallback = AGY_EFFORT[effort];
  const raw = model?.trim().toLowerCase();
  if (!raw) return fallback;

  const base = raw.replace(EFFORT_SUFFIX_RE, '');
  const ids = catalogIds ?? readCatalog().antigravity ?? [];
  const familyEfforts = new Set<string>();
  const prefix = `${base}-`;
  for (const id of ids) {
    const lower = id.trim().toLowerCase();
    if (!lower.startsWith(prefix)) continue;
    const suffix = lower.slice(prefix.length);
    if (EFFORT_SUFFIX_RE.test(`-${suffix}`)) familyEfforts.add(suffix);
  }
  if (familyEfforts.size > 0) {
    return familyEfforts.has(desired) ? desired : fallback;
  }

  if (raw === `${base}-${desired}`) return desired;
  if (desired === 'xhigh' && KNOWN_XHIGH_FAMILY_RE.test(base)) return 'xhigh';
  return fallback;
}

/**
 * ARG ORDER (from agy headless docs; monoes/mono-agent-src#1961):
 *   agy --input-format stream-json --output-format stream-json
 *       [--model X] [--effort L] [--dangerously-skip-permissions]
 *       [--continue | --conversation <id>]
 * The prompt is written as one NDJSON `user` event on stdin instead of
 * `-p <prompt>`, so prompts >128 KiB don't fail with E2BIG on Linux
 * (MAX_ARG_STRLEN).
 */
export function buildAgyCliArgs(
  args: AgentRunArgs,
  conversationId: string | undefined,
  catalogIds?: readonly string[],
): string[] {
  const cliArgs: string[] = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (args.model) cliArgs.push('--model', args.model);
  if (args.effort) cliArgs.push('--effort', resolveAgyEffort(args.effort, args.model, catalogIds));
  // #482 `--sandbox restricted` (any access mode): no skip, so agy's own
  // rules auto-deny what they would ask about.
  // mono-agent-src#1964 confined: no skip either, and no slash commands
  // (streamTurn also gives it a temp cwd with a deny-all PreToolUse hook).
  if (isConfinedAgyRun(args)) {
    cliArgs.push('--disable-slash-commands');
  } else if (args.sandbox !== 'restricted') {
    cliArgs.push('--dangerously-skip-permissions');
  }
  if (conversationId) cliArgs.push('--conversation', conversationId);
  return cliArgs;
}

/** Build the child process env for `agy`: strip ambient ANTHROPIC_* keys
 *  (o-18) and never expose MONOMIND_AGY_HOME (host credential source path). */
export function buildAgyChildEnv(
  processEnv: NodeJS.ProcessEnv,
  roleEnv: Record<string, string>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...omitAnthropicManagedKeys(processEnv), ...roleEnv };
  delete merged[AGY_HOME_ENV];
  return merged;
}

// The opening marker TOOL_CALL_RE looks for (see tool-fence.ts:
// /```tool_call\s*\n([\s\S]*?)```/g). computeSafeChunk matches on this
// literal substring rather than the full regex (including its \s*\n
// requirement) — a deliberate simplification: the only cost of being
// slightly less strict is that literal prose containing "```tool_call" not
// followed by a real fence body would be held back until the step ends,
// at which point it flushes as-is (matching TOOL_CALL_RE's own behavior
// for anything that never forms a complete, well-closed fence). That is
// an acceptable, self-correcting edge case for something the model is
// never instructed to write outside the real fence protocol.
const FENCE_OPEN = '```tool_call';

/**
 * Fence-boundary-aware incremental streaming cursor. Given the full text
 * accumulated so far for one in-progress agent_response step and how much
 * of it (from the start) has already been surfaced as visible text, returns
 * the additional prefix that is now also safe to surface, plus the new
 * high-water mark to pass back in on the next call.
 *
 * "Safe" means: never any part of an unclosed ```tool_call fence (its
 * content must never reach the user, complete or not — same as
 * TOOL_CALL_RE's own stripping), and never a trailing partial match of the
 * "```tool_call" opening marker itself, which could still complete into a
 * real fence as more text arrives on the next call. A complete fence found
 * along the way is skipped in its entirety — scanning resumes right after
 * its closing ``` — so the fence never appears in the returned chunk.
 *
 * Pure and only ever reads forward from flushedUpTo, so calling it once
 * per accumulated string or once per tiny incremental slice (as real
 * per-token deltas arrive) converges on the identical assembled output —
 * exercised directly in this file's own test suite.
 */
export function computeSafeChunk(
  text: string,
  flushedUpTo: number,
): { chunk: string; safeEnd: number } {
  let cursor = flushedUpTo;
  let visibleStart = flushedUpTo;
  let chunk = '';
  for (;;) {
    const openIdx = text.indexOf(FENCE_OPEN, cursor);
    if (openIdx === -1) {
      // No complete opening marker ahead. The tail might still be the
      // start of one forming — hold back the longest suffix of the
      // unscanned text that exactly matches a prefix of FENCE_OPEN.
      const tail = text.slice(cursor);
      let holdBack = 0;
      for (let n = Math.min(FENCE_OPEN.length - 1, tail.length); n > 0; n--) {
        if (FENCE_OPEN.startsWith(tail.slice(-n))) {
          holdBack = n;
          break;
        }
      }
      const safeEnd = text.length - holdBack;
      chunk += text.slice(visibleStart, safeEnd);
      return { chunk, safeEnd };
    }
    // Everything before the opening marker is safe.
    chunk += text.slice(visibleStart, openIdx);
    const closeIdx = text.indexOf('```', openIdx + FENCE_OPEN.length);
    if (closeIdx === -1) {
      // Opened but not yet closed — nothing from here on is safe yet.
      return { chunk, safeEnd: openIdx };
    }
    // Fully closed — skip the entire fence, keep scanning after it.
    cursor = closeIdx + 3;
    visibleStart = cursor;
  }
}

/** Build the actionable error for a failed agy turn. */
export function turnError(outcome: TurnOutcome, round: number, _bin: string): Error {
  if (outcome.timedOut) {
    return new Error(
      `AntigravityAgentRunner: agy turn (tool round ${round}) exceeded the ${Math.round(TURN_TIMEOUT_MS / 60000)}min ` +
        `turn timeout and was killed.${outcome.stderrTail ? ` stderr: ${outcome.stderrTail.slice(-500)}` : ''}`,
    );
  }
  if (outcome.idleTimedOut) {
    return new Error(
      `AntigravityAgentRunner: agy turn (tool round ${round}) produced no result event for ` +
        `${Math.round(POST_STEP_IDLE_MS / 1000)}s after the last step finished and was killed.` +
        `${outcome.stderrTail ? ` stderr: ${outcome.stderrTail.slice(-500)}` : ''}`,
    );
  }
  // Fatal provider errors (auth/permission/quota — classified from the result
  // envelope's error string AND stderr): report what actually happened, and
  // tag the error so the daemon does NOT restart into the same guaranteed
  // failure (a restart on quota exhaustion can only hang or fail again).
  const cls = classifyStderr(`${outcome.error ?? ''}\n${outcome.stderrTail}`);
  if (cls.fatal) {
    const err = new Error(
      `AntigravityAgentRunner: FATAL provider error (${cls.label}) on turn ${round} — not retrying.` +
        (outcome.error ? ` error: ${outcome.error}` : '') +
        (outcome.stderrTail ? ` stderr: ${outcome.stderrTail.slice(-500)}` : ''),
    );
    (err as Error & { fatal?: boolean }).fatal = true;
    return err;
  }
  return new Error(
    `AntigravityAgentRunner: agy failed (exit ${outcome.exitCode})` +
      (outcome.error ? `: ${outcome.error}` : '') +
      (outcome.stderrTail ? `\nstderr: ${outcome.stderrTail.slice(-500)}` : ''),
  );
}
