/**
 * Idle-watchdog deadline (#296, capability `org-idle-deadline`).
 *
 * The daemon's idle watchdog (daemon.ts) keeps its clock in memory, but
 * `org status --json` runs in another process. The watchdog therefore
 * publishes its projected stop time to `<org>/idle-watchdog.json` on each
 * check, and status reads it back. It is a file, not a bus event, because
 * every bus event counts as org activity and would reset the very clock
 * it reports.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonFileAtomic } from '../shared/json-file.js';
import { projectOrgsDir } from './types.js';

export const IDLE_WATCHDOG_FILE = 'idle-watchdog.json';

/** Why there is no deadline right now. Every value except `disabled` is a
 *  legitimate wait the watchdog will not nudge or stop through. */
export type IdleHold =
  | 'disabled'
  | 'restarting'
  | 'pending-gate'
  | 'pending-question'
  | 'pending-approval'
  | 'endpoint-reply-due'
  | 'task-blocked';

/** Every hold reason except `disabled` describes a *wait*: the run is alive
 *  and legitimately not progressing yet. `disabled` is the operator having
 *  switched the watchdog off (`run_config.idle_minutes: 0`), which is not a
 *  wait and not a stall. */
export type WaitHold = Exclude<IdleHold, 'disabled'>;

/** ADR-O001 D4 — "every hold carries a deadline". The shape makes a hold
 *  with no expiry unrepresentable: a wait hold MUST name the instant it stops
 *  suppressing the idle clock. A `hold` used to be a bare reason string and a
 *  `null` deadline, which disabled the idle stop for as long as the reason
 *  held — measured live at 8.3 hours on `{"hold":"pending-question"}`, with
 *  the first turn after the gap costing $17.33 because the prompt cache had
 *  long since expired. */
export type IdleHoldState =
  { reason: 'disabled'; until: null } | { reason: WaitHold; until: string };

/** How long any single wait may suppress the idle watchdog before the run
 *  goes back on the normal nudge-then-stop path. Deliberately generous — a
 *  human answering a question, approving a tool call or resolving a gate has
 *  an hour — and deliberately finite, because the alternative measured 8.3
 *  hours. An expired hold does not stop the run by itself: it hands the run
 *  back to the idle clock, which nudges the boss first. */
export const HOLD_TTL_MS = 60 * 60_000;

/** One watchdog tick's view of the current hold. `since` anchors the deadline
 *  to when the reason FIRST appeared — recomputing it per tick is exactly how
 *  a hold lives forever. `alarmed` keeps the expiry audit event to one per
 *  spell (same "once, not every tick" rule as `resolvedIdleNudgeCount`). */
export interface HoldTrack {
  reason: WaitHold;
  since: number;
  alarmed: boolean;
}

/** Advance the hold tracker one watchdog tick.
 *  - `hold` is the hold still in force, or null once it has expired (or when
 *    nothing is holding) — null means the caller runs its normal idle checks.
 *  - `expired` names the reason on the single tick the deadline passes, so
 *    the caller can say so loudly once instead of every 30 seconds.
 *
 *  A wait that knows its own end (a task blocked until a stated real-world
 *  time) passes that instant as `until` and keeps it; everything else — the
 *  waits on a human or a remote peer, which are the ones that can wait
 *  forever — gets `ttlMs` from when the reason first appeared. A changed
 *  reason is a new wait and gets a fresh deadline. */
export function advanceHold(
  prev: HoldTrack | null,
  wait: WaitHold | { reason: WaitHold; until: number } | null,
  now: number,
  ttlMs: number = HOLD_TTL_MS,
  /** A stored stamp in wall-clock terms, and `now` as a stamp (host-suspend.ts). */
  awake: (since: number) => number = (since) => since,
  stamp: number = now,
): { track: HoldTrack | null; hold: IdleHoldState | null; expired: WaitHold | null } {
  if (!wait) return { track: null, hold: null, expired: null };
  const reason = typeof wait === 'string' ? wait : wait.reason;
  const track: HoldTrack =
    prev && prev.reason === reason ? prev : { reason, since: stamp, alarmed: false };
  const until = typeof wait === 'string' ? awake(track.since) + ttlMs : wait.until;
  if (now < until)
    return { track, hold: { reason, until: new Date(until).toISOString() }, expired: null };
  return { track: { ...track, alarmed: true }, hold: null, expired: track.alarmed ? null : reason };
}

/** ADR-O001 D4 — the no-progress detector, Gas Town's "30 minutes hooked
 *  without progress" alarm. The idle clock is org-wide and says nothing at
 *  all while a hold is in force, so a role that is nominally working while
 *  producing no bus activity has to be surfaced on its own. A role that has
 *  ended or crashed is silent for a good reason and is not reported. */
export const NO_PROGRESS_MS = 30 * 60_000;

/** Whether a live role has work it could be stalled on: a running task, mail
 *  it has not taken yet, or a turn in progress (it is not parked on its
 *  mailbox). A role with none of these — no task, nothing queued, parked
 *  waiting for mail, or its process down after session_idle_exit_ms — is
 *  idle by design, and its silence is not a stall. */
export function hookedOnWork(r: {
  runningTask: boolean;
  queuedMail: boolean;
  awaitingMail: boolean;
}): boolean {
  return r.runningTask || r.queuedMail || !r.awaitingMail;
}

export function noProgressRoles(
  roles: ReadonlyArray<{ id: string; working: boolean; lastActivity: number; alarmed: boolean }>,
  now: number,
  thresholdMs: number = NO_PROGRESS_MS,
): Array<{ id: string; silentMs: number }> {
  return roles
    .filter((r) => r.working && !r.alarmed && now - r.lastActivity >= thresholdMs)
    .map((r) => ({ id: r.id, silentMs: now - r.lastActivity }));
}

export interface IdleWatchdogRecord {
  run: string;
  idle_minutes: number;
  /** ISO time the watchdog stops the run if nothing happens before then. */
  idle_stop_at: string | null;
  /** #352: ISO time the next idle nudge to the boss is due, or null when no
   *  further nudge will be sent (one is outstanding, the cap is reached, the
   *  boss is unreachable, or a hold is in force). */
  next_nudge_at?: string | null;
  hold: IdleHoldState | null;
}

/** When the watchdog stops the run, assuming no further activity. The stop
 *  lands on the first check at or after this time (checks run every
 *  min(idle/2, 30s)), so treat it as the earliest stop, not an exact one.
 *  - after a nudge: one more idle window from the nudge;
 *  - nudge cap reached, or boss unreachable: at the end of this idle window;
 *  - otherwise: a nudge at the end of this window, then one more window. */
export function projectIdleStop(s: {
  lastActivity: number;
  nudgedAt: number;
  nudges: number;
  maxNudges: number;
  idleMs: number;
  bossReachable: boolean;
}): number {
  if (s.nudgedAt !== 0) return s.nudgedAt + s.idleMs;
  if (s.nudges >= s.maxNudges || !s.bossReachable) return s.lastActivity + s.idleMs;
  return s.lastActivity + 2 * s.idleMs;
}

/** #352: when the watchdog next nudges the boss, assuming no further
 *  activity — the end of this idle window, if a nudge is still to come. */
export function projectIdleNudge(s: {
  lastActivity: number;
  nudgedAt: number;
  nudges: number;
  maxNudges: number;
  idleMs: number;
  bossReachable: boolean;
}): number | null {
  if (s.nudgedAt !== 0 || s.nudges >= s.maxNudges || !s.bossReachable) return null;
  return s.lastActivity + s.idleMs;
}

function recordPath(root: string, name: string): string {
  return join(projectOrgsDir(root), name, IDLE_WATCHDOG_FILE);
}

export function writeIdleRecord(root: string, name: string, rec: IdleWatchdogRecord): void {
  writeJsonFileAtomic(recordPath(root, name), rec);
}

/** The record `run` published, or null when there is none (or it is another
 *  run's, or unreadable). */
export function readIdleRecord(root: string, name: string, run: string): IdleWatchdogRecord | null {
  const p = recordPath(root, name);
  if (!existsSync(p)) return null;
  try {
    const rec = JSON.parse(readFileSync(p, 'utf8')) as IdleWatchdogRecord;
    return rec.run === run ? rec : null;
  } catch {
    return null;
  }
}

export function clearIdleRecord(root: string, name: string): void {
  rmSync(recordPath(root, name), { force: true });
}

/** Status fields for a running org. A missing or mismatched record (a daemon
 *  older than this feature, or one that has not checked yet) is reported as
 *  `idle_hold: 'unknown'` rather than guessed. */
export function readIdleStatus(
  root: string,
  name: string,
  run: string | undefined,
  now = Date.now(),
): {
  idle_stop_at: string | null;
  idle_stop_in_seconds: number | null;
  idle_hold: IdleHold | 'unknown' | null;
  /** ISO time the hold expires and the idle clock resumes (ADR-O001 D4).
   *  `null` for `disabled`, and for a record written by a pre-D4 daemon whose
   *  holds had no deadline at all. */
  idle_hold_until?: string | null;
} {
  const unknown = { idle_stop_at: null, idle_stop_in_seconds: null, idle_hold: 'unknown' as const };
  const rec = run ? readIdleRecord(root, name, run) : null;
  if (!rec) return unknown;
  if (!rec.idle_stop_at) {
    // A pre-D4 daemon wrote the reason as a bare string with no deadline.
    const hold = rec.hold as IdleHoldState | IdleHold | null;
    return typeof hold === 'string'
      ? { idle_stop_at: null, idle_stop_in_seconds: null, idle_hold: hold, idle_hold_until: null }
      : {
          idle_stop_at: null,
          idle_stop_in_seconds: null,
          idle_hold: hold?.reason ?? null,
          idle_hold_until: hold?.until ?? null,
        };
  }
  return {
    idle_stop_at: rec.idle_stop_at,
    idle_stop_in_seconds: Math.max(0, Math.round((Date.parse(rec.idle_stop_at) - now) / 1000)),
    idle_hold: null,
    idle_hold_until: null,
  };
}

export interface OpenTaskSummary {
  id: string;
  title: string;
  status: 'pending' | 'ready' | 'running' | 'blocked';
  assignee: string;
}

const OPEN_TASK_STATUSES = new Set(['pending', 'ready', 'running', 'blocked']);

/** Non-terminal tasks in a DAG, projected to the compact summary included on
 *  idle nudges and `org-stopped` events. */
export function openTasksOf(
  tasks: ReadonlyArray<{
    id: string;
    title: string;
    status: string;
    assignee: string;
  }>,
): OpenTaskSummary[] {
  return tasks
    .filter((t): t is OpenTaskSummary => OPEN_TASK_STATUSES.has(t.status))
    .map((t) => ({ id: t.id, title: t.title, status: t.status, assignee: t.assignee }));
}

/** Concise multi-line listing of open tasks appended to the boss's `[watchdog]`
 *  nudge so the boss sees stuck work without spending an extra `org_tasks` round. */
export function formatOpenTasksForNudge(
  tasks: ReadonlyArray<{
    id: string;
    title: string;
    status: string;
    assignee: string;
    createdAt?: number;
    startedAt?: number;
  }>,
  roleActivity: ReadonlyMap<string, number>,
  now = Date.now(),
  maxItems = 10,
): string {
  const open = tasks.filter((t) => OPEN_TASK_STATUSES.has(t.status));
  if (open.length === 0) return '';
  const lines = open.slice(0, maxItems).map((t) => {
    const lastSeen = roleActivity.get(t.assignee) ?? t.startedAt ?? t.createdAt;
    const silentPart =
      typeof lastSeen === 'number'
        ? `, silent ${Math.max(0, Math.round((now - lastSeen) / 60_000))}m`
        : '';
    return `- ${t.id} [${t.status}] (${t.assignee}${silentPart}): ${t.title}`;
  });
  if (open.length > maxItems) lines.push(`- ... +${open.length - maxItems} more`);
  return `\nOpen tasks (${open.length}):\n${lines.join('\n')}`;
}

/** Inline summary of open tasks rendered into the `org-stopped` message so
 *  operators see which tasks were left open without digging through runtime.json. */
export function formatOpenTasksForStop(
  openTasks: ReadonlyArray<OpenTaskSummary>,
  maxItems = 5,
): string {
  if (openTasks.length === 0) return '';
  const parts = openTasks
    .slice(0, maxItems)
    .map((t) => `${t.id} [${t.status}] ${t.assignee}: ${t.title}`);
  if (openTasks.length > maxItems) parts.push(`+${openTasks.length - maxItems} more`);
  return parts.join('; ');
}
