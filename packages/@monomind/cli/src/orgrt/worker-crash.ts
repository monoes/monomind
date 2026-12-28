// packages/@monomind/cli/src/orgrt/worker-crash.ts
// Terminal worker crash cleanup: fail the crashed worker's running tasks and
// surface any unread queued mailbox messages in the coordinator crash notice.

import type { AgentRuntime, RunningOrg } from './daemon-types.js';
import { isOrgFatalError } from './kimicode-runner-parse.js';
import { Mailbox } from './mailbox.js';
import { hasQueuedTaskAssignment } from './org-start-kickoff.js';
import { classifyProviderLimit } from './provider-limit.js';
import type { OrgRole } from './types.js';
import { workerCrashNotice } from './worker-crash-notice.js';

const MAX_REPORTED_MAIL = 10;
const MAX_MAIL_EXCERPT_CHARS = 500;

/** Transition running tasks assigned to a terminally crashed worker to failed,
 *  collect unread non-internal mail left in its mailbox, and notify the boss. */
export function handleWorkerTerminalCrash(opts: {
  running: RunningOrg;
  role: OrgRole;
  mailbox: Mailbox;
  message: string;
  isContextLimit: boolean;
}): void {
  const { running, role, mailbox, message, isContextLimit } = opts;
  const failedTasks: string[] = [];
  const failReason = `worker "${role.id}" crashed: ${message}`;
  for (const task of running.taskDag?.all() ?? []) {
    if (task.assignee !== role.id || task.status !== 'running') continue;
    running.taskDag!.fail(task.id, failReason);
    failedTasks.push(task.id);
  }
  const unreadMail = mailbox
    .serialize()
    .queue.filter((m) => !mailbox.isInternal(m) && !m.startsWith(Mailbox.CONTINUE_PREFIX));
  const bossRt = running.agents.get(running.bossRoleId);
  // A crashed coordinator's mailbox is closed. With a restart due, the notice
  // waits in it: the restart checkpoint hands the queue to the new coordinator.
  const restartDue = running.bossRestartScheduled === true;
  if (!bossRt || (bossRt.mailbox.isClosed && !restartDue)) return;
  const guidance = isContextLimit
    ? ' This was a context-window overflow — re-dispatching the same task verbatim will fail identically. Break the work into smaller pieces (one file or section at a time) and do not paste large file contents in a single message.'
    : '';
  const parts = [workerCrashNotice(role, message, guidance)];
  if (failedTasks.length > 0) {
    parts.push(`Failed running task(s): ${failedTasks.join(', ')}.`);
  }
  if (unreadMail.length > 0) {
    const shown = unreadMail
      .slice(0, MAX_REPORTED_MAIL)
      .map((m) =>
        m.length > MAX_MAIL_EXCERPT_CHARS ? `${m.slice(0, MAX_MAIL_EXCERPT_CHARS)}...` : m,
      )
      .map((m) => `- ${m.replace(/\s+/g, ' ').trim()}`);
    if (unreadMail.length > MAX_REPORTED_MAIL) {
      shown.push(`- ... +${unreadMail.length - MAX_REPORTED_MAIL} more`);
    }
    parts.push(
      `Unread mail left in "${role.id}"'s mailbox (${unreadMail.length}):\n${shown.join('\n')}`,
    );
  }
  bossRt.mailbox.push(parts.join('\n'), { keepWhenClosed: restartDue });
  running.bus.emit({
    type: 'audit',
    from: running.bossRoleId,
    reason: 'worker-crashed',
    msg: `worker "${role.id}" crashed (contextLimit=${isContextLimit}); coordinator notified to reassign`,
    data: { roleId: role.id, failedTasks, unreadMail: unreadMail.length },
  });
}

/** True when a turn error caught during an org completion drain is transient
 *  (e.g. 529, 429 rate limit, network blip) or a turn-limit stop rather than a
 *  lasting/fatal failure. */
export function isDrainTransientError(opts: {
  err: unknown;
  message: string;
  fatal: boolean;
  isTurnLimit: boolean;
  attempt: number;
  maxAttempts: number;
}): boolean {
  const { err, message, fatal, isTurnLimit, attempt, maxAttempts } = opts;
  if (isOrgFatalError(err, message)) return false;
  if (fatal) {
    const isRateLimit =
      classifyProviderLimit(message) === 'rate-limited' &&
      (err as { noOrgRestart?: boolean } | null)?.noOrgRestart !== true;
    if (!isRateLimit) return false;
  }
  return isTurnLimit || attempt < maxAttempts;
}

/** If a turn error caught during an org completion drain is transient or a turn
 *  limit (not a lasting/fatal error), keep the role resumable, put any running
 *  task not already queued back to 'ready' so resume redoes it once, and return
 *  true. Returns false for lasting failures or non-drain errors. */
export function tryFinishDrainInterruptedTurn(opts: {
  running: RunningOrg;
  role: OrgRole;
  runtime: AgentRuntime;
  mailbox: Mailbox;
  stopping: boolean;
  err: unknown;
  message: string;
  fatal: boolean;
  isTurnLimit: boolean;
  attempt: number;
  maxAttempts: number;
}): boolean {
  const { running, role, runtime, mailbox, stopping, message } = opts;
  if (!mailbox.isDraining || mailbox.isClosed || !stopping) return false;
  if (!isDrainTransientError(opts)) return false;
  const queued = mailbox.serialize().queue;
  for (const task of running.taskDag?.all() ?? []) {
    if (task.assignee !== role.id || task.status !== 'running') continue;
    if (hasQueuedTaskAssignment(queued, task.id)) continue;
    running.taskDag!.requeue(task.id);
  }
  runtime.status = 'ended';
  running.bus.emit({
    type: 'status',
    from: role.id,
    reason: 'drain-interrupted',
    msg: `agent "${role.id}" turn ended during stop drain (${message}) — saved as resumable`,
    data: { agentId: role.id, error: message },
  });
  return true;
}
