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
  /context[-_ ]?(?:window|length|size|limit)|maximum[-_ ]context|(?:input|prompt)[-_ ]tokens?(?:[-_ ]count)?[^\n]{0,30}\bexceed(?:s|ed)\b|exceed(?:s|ed)?\b[^\n]{0,24}\b(?:context|(?:max(?:imum)?|model|input|prompt)[-_ ](?:number of )?tokens?|token[-_ ]limit)|(?:model[-_ ]|input[-_ ]|prompt[-_ ]|max(?:imum)?[-_ ])?token[-_ ]limit[-_ ]exceeded|too many tokens|(?:prompt|input)(?:[-_ ]is)?[-_ ]too[-_ ]long/i;

export const CONTEXT_LIMIT_NOTE_PREFIX = '[system:context-limit]';

interface ContextLimitFailureInfo {
  unsettledPrompts?: string[];
  taskKey?: string;
}

const failureMeta = new WeakMap<object, ContextLimitFailureInfo>();

export function recordContextLimitFailure(err: unknown, info: ContextLimitFailureInfo): void {
  if (!err || typeof err !== 'object') return;
  const prev = failureMeta.get(err) ?? {};
  failureMeta.set(err, {
    unsettledPrompts: info.unsettledPrompts ?? prev.unsettledPrompts,
    taskKey: info.taskKey ?? prev.taskKey,
  });
}

export function getContextLimitFailure(err: unknown): ContextLimitFailureInfo | undefined {
  return err && typeof err === 'object' ? failureMeta.get(err) : undefined;
}

function stripContextLimitNote(text: string): string {
  return text
    .split('\n\n')
    .filter((p) => !p.startsWith(CONTEXT_LIMIT_NOTE_PREFIX))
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
}): Promise<void> {
  const { daemon, running, roleId, mailbox, err, reclaimedCount } = opts;
  const meta = getContextLimitFailure(err);
  const unsettled = meta?.unsettledPrompts ?? [];
  const missingCount = Math.max(0, unsettled.length - reclaimedCount);
  if (missingCount > 0) {
    const missing = unsettled.slice(0, missingCount).map(stripContextLimitNote).filter(Boolean);
    if (missing.length > 0) mailbox.prepend(missing);
  }
  const currentQueue = mailbox.serialize().queue;
  const heldTaskIds = new Set(running.pendingDispatch?.get(roleId)?.tasks?.values() ?? []);
  const scopedTaskKey =
    meta?.taskKey && meta.taskKey !== ROLE_SESSION_KEY ? meta.taskKey : undefined;

  const openTaskLines: string[] = [];
  for (const task of running.taskDag?.all() ?? []) {
    if (task.assignee !== roleId) continue;
    if (scopedTaskKey && task.id !== scopedTaskKey) continue;
    const isOpen =
      task.status === 'running' || (task.status === 'blocked' && !task.heldForAssignee);
    if (!isOpen || heldTaskIds.has(task.id)) continue;
    const header = `${taskTag(task)} ${task.title}`;
    if (queueHasFullTaskDispatch(currentQueue, header, task.brief)) continue;
    openTaskLines.push(await dispatchLine(daemon, running, task));
  }

  const note =
    `${CONTEXT_LIMIT_NOTE_PREFIX} Your earlier session was too long and hit the context window limit, ` +
    'so you are continuing in a fresh session. Check workspace files for work already completed before continuing.';
  mailbox.prepend([[...openTaskLines, note].join('\n\n')]);
}
