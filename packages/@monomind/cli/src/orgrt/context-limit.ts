// packages/@monomind/cli/src/orgrt/context-limit.ts
import type { OrgDaemon } from './daemon.js';
import type { RunningOrg } from './daemon-types.js';
import { taskTag } from './loadouts.js';
import { type Mailbox, parseMergedMessages } from './mailbox.js';
import { ROLE_SESSION_KEY } from './session-ledger.js';
import { dispatchLine } from './task-provenance.js';

/** Recognizes provider context-window-overflow error messages so roles start
 *  fresh sessions and coordinators trigger a bounded org restart. */
export const CONTEXT_LIMIT_RE =
  /context[-_ ]?(?:window|length|size|limit)(?:[-_ ]limit)?[^\n]{0,24}(?:exceed(?:s|ed)?|exhausted|full|overflow(?:ed)?|reached|too[-_ ](?:large|long|small))|(?:exceed(?:s|ed)?|reach(?:es|ed)?|hit|over)\b[^\n]{0,30}\bcontext[-_ ]?(?:window|length|size|limit)|maximum[-_ ]context[-_ ]?(?:length|window|size|limit)?|(?:input|prompt)[-_ ]tokens?(?:[-_ ]count)?[^\n]{0,30}\bexceed(?:s|ed)\b|exceed(?:s|ed)?\b[^\n]{0,24}\b(?:(?:max(?:imum)?|model|input|prompt)[-_ ](?:number of )?tokens?|token[-_ ]limit)|(?:model[-_ ]|input[-_ ]|prompt[-_ ]|max(?:imum)?[-_ ])?token[-_ ]limit[-_ ]exceeded|too many tokens|(?:prompt|input)(?:[-_ ]is)?[-_ ]too[-_ ]long/i;

export const CONTEXT_LIMIT_NOTE_PREFIX = '[system:context-limit]';
export const CONTEXT_LIMIT_UNCERTAIN_PREFIX = '[system:uncertain-delivery]';
export const MAX_CONTEXT_LIMIT_RESTARTS_WITHOUT_TASK = 3;
/** Most messages re-sent as "may already have been handled" when that is only a guess; the newest are kept. */
export const MAX_UNCERTAIN_BATCHES = 10;

const CONTEXT_LIMIT_NOTE_LINE = `${CONTEXT_LIMIT_NOTE_PREFIX} Your earlier session was too long and hit the context window limit, `;

const UNCERTAIN_BATCH_LINE = `${CONTEXT_LIMIT_UNCERTAIN_PREFIX} The message below was pulled while an earlier turn was running and may already have been handled; check before acting on it.`;

interface RoleOverflowState {
  overflowsSinceReset: number;
  restartsWithoutFinishedTask: number;
}

const orgOverflowStates = new WeakMap<RunningOrg, Map<string, RoleOverflowState>>();

function roleOverflowState(running: RunningOrg, roleId: string): RoleOverflowState {
  let byRole = orgOverflowStates.get(running);
  if (!byRole) {
    byRole = new Map();
    orgOverflowStates.set(running, byRole);
  }
  let st = byRole.get(roleId);
  if (!st) {
    st = { overflowsSinceReset: 0, restartsWithoutFinishedTask: 0 };
    byRole.set(roleId, st);
  }
  return st;
}

/** Reset the consecutive overflow counter when the role completes a turn on
 *  new mail (not part of the re-sent assignment/note) and has not overflowed
 *  more than once since the last reset. */
export function noteRoleTurnCompleted(
  running: RunningOrg,
  roleId: string,
  hasNewMail: boolean,
): void {
  if (!hasNewMail) return;
  const st = orgOverflowStates.get(running)?.get(roleId);
  if (st && st.overflowsSinceReset <= 1) {
    st.overflowsSinceReset = 0;
  }
}

/** Reset both the overflow counter and the unfinished-task restart counter
 *  when `org_task_done` is accepted for the role. */
export function noteRoleTaskCompleted(running: RunningOrg, roleId: string): void {
  const st = orgOverflowStates.get(running)?.get(roleId);
  if (st) {
    st.overflowsSinceReset = 0;
    st.restartsWithoutFinishedTask = 0;
  }
}

/** Record a context-limit overflow on `roleId` and return a terminal crash
 *  message if it exceeds either the consecutive-without-progress cap or the
 *  per-run unfinished-task restart cap; returns null if a restart is allowed. */
export function checkRoleContextLimitFailure(
  running: RunningOrg,
  roleId: string,
  message: string,
): string | null {
  const st = roleOverflowState(running, roleId);
  st.overflowsSinceReset++;
  if (st.overflowsSinceReset >= 2) {
    return `context limit exceeded twice in a row without progress: ${message}`;
  }
  if (st.restartsWithoutFinishedTask >= MAX_CONTEXT_LIMIT_RESTARTS_WITHOUT_TASK) {
    return `context limit exceeded after ${MAX_CONTEXT_LIMIT_RESTARTS_WITHOUT_TASK} restarts without finishing a task: ${message}`;
  }
  return null;
}

/** Count an approved context-limit restart after retry-budget checks pass. */
export function noteRoleContextLimitRestart(running: RunningOrg, roleId: string): void {
  roleOverflowState(running, roleId).restartsWithoutFinishedTask++;
}

/** Current context-limit restart attempt index (resets on accepted `org_task_done`). */
export function roleContextLimitAttempts(running: RunningOrg, roleId: string): number {
  return orgOverflowStates.get(running)?.get(roleId)?.restartsWithoutFinishedTask ?? 0;
}

interface ContextLimitFailureInfo {
  uncertainBatches?: string[][];
  unsettledPrompts?: string[];
  exact?: boolean;
  taskKey?: string;
}

const failureMeta = new WeakMap<object, ContextLimitFailureInfo>();

export function recordContextLimitFailure(err: unknown, info: ContextLimitFailureInfo): void {
  if (!err || typeof err !== 'object') return;
  const prev = failureMeta.get(err) ?? {};
  failureMeta.set(err, {
    uncertainBatches: info.uncertainBatches ?? prev.uncertainBatches,
    unsettledPrompts: info.unsettledPrompts ?? prev.unsettledPrompts,
    exact: info.exact ?? prev.exact,
    taskKey: info.taskKey ?? prev.taskKey,
  });
}

export function getContextLimitFailure(err: unknown): ContextLimitFailureInfo | undefined {
  return err && typeof err === 'object' ? failureMeta.get(err) : undefined;
}

function stripContextLimitNote(text: string): string {
  return text
    .split('\n\n')
    .filter((p) => !p.startsWith(CONTEXT_LIMIT_NOTE_LINE))
    .join('\n\n')
    .trim();
}

function stripRecoveryNotes(text: string): string {
  return text
    .split('\n\n')
    .filter((p) => !p.startsWith(CONTEXT_LIMIT_NOTE_LINE) && p !== UNCERTAIN_BATCH_LINE)
    .join('\n\n')
    .trim();
}

function queueHasFullTaskDispatch(
  queue: readonly string[],
  header: string,
  brief?: string,
): boolean {
  for (const raw of queue) {
    for (const part of parseMergedMessages(raw) ?? [raw]) {
      if (part.includes(header) && (!brief || part.includes(brief))) return true;
    }
  }
  return false;
}

/** Re-queue the role's open assignment (open task text + unfinished messages)
 *  plus a short note that the earlier session was too long, omitting finished work. */
export async function requeueOpenAssignmentAfterContextLimit(opts: {
  daemon: OrgDaemon;
  running: RunningOrg;
  roleId: string;
  mailbox: Mailbox;
  err: unknown;
  reclaimedCount: number;
  runtime?: { sessionId?: string };
  sessionOpts?: { resumeSessionId?: string };
}): Promise<void> {
  const { daemon, running, roleId, mailbox, err, runtime, sessionOpts } = opts;
  let { reclaimedCount } = opts;
  if (runtime?.sessionId) running.sessionLedger?.dropSessionId(roleId, runtime.sessionId);
  if (runtime) runtime.sessionId = undefined;
  if (sessionOpts) sessionOpts.resumeSessionId = undefined;
  const meta = getContextLimitFailure(err);
  if (meta?.exact) {
    // The session's record is complete; what the mailbox put back repeats it,
    // and may hold mail that was already answered.
    for (; reclaimedCount > 0; reclaimedCount--) mailbox.removeQueued(mailbox.peek() ?? '');
  }
  const uncertainBatches = meta?.uncertainBatches ?? [];
  const uncertainFlat = uncertainBatches.flat();
  const unsettled = meta?.unsettledPrompts ?? [];
  const reclaimedUncertain = Math.max(
    0,
    Math.min(uncertainFlat.length, reclaimedCount - unsettled.length),
  );
  if (reclaimedUncertain > 0) {
    for (const raw of uncertainFlat.slice(uncertainFlat.length - reclaimedUncertain)) {
      if (mailbox.peek() === raw) mailbox.removeQueued(raw);
    }
  }
  const reclaimedUnsettled = Math.min(unsettled.length, reclaimedCount);
  const missingCount = Math.max(0, unsettled.length - reclaimedUnsettled);
  if (missingCount > 0) {
    const missing = unsettled.slice(0, missingCount).map(stripContextLimitNote).filter(Boolean);
    // With exact lifecycle events, unsettledPrompts were never started in the
    // overflowing session; completing them in the fresh session is real new-mail
    // progress, not a re-sent assignment.
    if (missing.length > 0) {
      mailbox.prepend(missing, meta?.exact ? undefined : { resentAssignment: true });
    }
  }
  if (uncertainBatches.length > 0) {
    const markedUncertain = uncertainBatches
      .map((batch) => batch.map(stripRecoveryNotes).filter(Boolean))
      .filter((batch) => batch.length > 0)
      .map((batch) => `${UNCERTAIN_BATCH_LINE}\n\n${batch.join('\n\n')}`);
    if (markedUncertain.length > 0) {
      mailbox.prepend(markedUncertain, { resentAssignment: true });
    }
  }
  const currentQueue = mailbox.serialize().queue;
  const heldTaskIds = new Set(running.pendingDispatch?.get(roleId)?.tasks?.values() ?? []);
  const scopedTaskKey =
    meta?.taskKey && meta.taskKey !== ROLE_SESSION_KEY ? meta.taskKey : undefined;

  const openTaskLines: string[] = [];
  const openTaskNames: string[] = [];
  for (const task of running.taskDag?.all() ?? []) {
    if (task.assignee !== roleId) continue;
    if (scopedTaskKey && task.id !== scopedTaskKey) continue;
    const isOpen =
      task.status === 'running' || (task.status === 'blocked' && !task.heldForAssignee);
    if (!isOpen || heldTaskIds.has(task.id)) continue;
    openTaskNames.push(`${task.id} ("${task.title}")`);
    const header = `${taskTag(task)} ${task.title}`;
    if (queueHasFullTaskDispatch(currentQueue, header, task.brief)) continue;
    openTaskLines.push(await dispatchLine(daemon, running, task));
  }

  const openSuffix =
    openTaskNames.length > 0 ? ` Open assignment: ${openTaskNames.join(', ')}.` : '';
  const note =
    CONTEXT_LIMIT_NOTE_LINE +
    'so you are continuing in a fresh session. Check workspace files for work already completed before continuing.' +
    openSuffix;
  mailbox.prepend([[...openTaskLines, note].join('\n\n')], { resentAssignment: true });
}
