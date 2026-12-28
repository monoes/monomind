// packages/@monomind/cli/src/orgrt/worker-crash.ts
// Terminal worker crash cleanup: fail the crashed worker's running tasks and
// surface any unread queued mailbox messages in the coordinator crash notice.

import type { RunningOrg } from './daemon-types.js';
import { Mailbox } from './mailbox.js';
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
  if (!bossRt || bossRt.mailbox.isClosed) return;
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
  bossRt.mailbox.push(parts.join('\n'));
  running.bus.emit({
    type: 'audit',
    from: running.bossRoleId,
    reason: 'worker-crashed',
    msg: `worker "${role.id}" crashed (contextLimit=${isContextLimit}); coordinator notified to reassign`,
    data: { roleId: role.id, failedTasks, unreadMail: unreadMail.length },
  });
}
