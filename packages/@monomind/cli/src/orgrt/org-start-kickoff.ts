// packages/@monomind/cli/src/orgrt/org-start-kickoff.ts
// Coordinator kickoff formatting and boss-restart role sanitization for org-start.ts.

import type { OrgCheckpoint, RoleCheckpoint } from './checkpoint.js';
import type { OrgDaemon } from './daemon.js';
import type { RunningOrg } from './daemon-types.js';
import { openTasksOf } from './idle-deadline.js';
import {
  formatMergedMessages,
  isRecoverableCloseReason,
  parseMergedMessages,
  type QueuedOrigin,
} from './mailbox.js';
import { readHistory } from './reporting.js';
import type { TaskDag } from './task-dag.js';

type RoleOriginsMap = Record<string, Record<string, QueuedOrigin>>;

/** In-memory verified mailbox origins carried only across an in-process
 *  coordinator restart; never persisted to runtime.json. */
const restartMailboxOrigins = new WeakMap<OrgDaemon, Map<string, RoleOriginsMap>>();

export function stashBossRestartOrigins(daemon: OrgDaemon, name: string, org: RunningOrg): void {
  const byRole: RoleOriginsMap = {};
  for (const [roleId, runtime] of org.agents) {
    const origins = runtime.mailbox.serialize().origins;
    if (origins) byRole[roleId] = origins;
  }
  let map = restartMailboxOrigins.get(daemon);
  if (!map) {
    map = new Map();
    restartMailboxOrigins.set(daemon, map);
  }
  map.set(name, byRole);
}

export function takeBossRestartOrigins(
  daemon: OrgDaemon,
  name: string,
): RoleOriginsMap | undefined {
  const map = restartMailboxOrigins.get(daemon);
  if (!map) return undefined;
  const origins = map.get(name);
  map.delete(name);
  return origins;
}

export function clearBossRestartOrigins(daemon: OrgDaemon, name: string): void {
  restartMailboxOrigins.get(daemon)?.delete(name);
}

const STALE_BOSS_MAIL_RE =
  /^(?:Org "[^"]+" (?:started|resumed) |\[system:turn-continue\]|\[system:context-limit\])/;
const NON_ASSIGNMENT_TASK_LINE_RE =
  /^\[task:[^\]\s]+\]\s+(?:\[loadout:[^\]]+\]\s+)?(?:(?:DONE|ESCALATED|NOT CLOSED|STILL OPEN)\s+—\s|CANCELLED\b)/;
const TASK_TAG_START_RE = /^\[task:([^\]\s]+)\]\s+/;
/** Runtime notices that share a batch with task lines (batchOrder puts them last). */
const SYSTEM_NOTICE_RE =
  /^\[(?:budget|deferred spawn|watch|watchdog|approval|delivery-integrity blocker)\] /;
const MAIL_HEADER_RE =
  /^\[(?:message from [^\]]+\] subject: |answer from human\] |question dismissed by human\] )/;

function stripSingleAssignments(msg: string, taskIds: ReadonlySet<string>): string | null {
  const parts = msg.split('\n\n');
  const kept: string[] = [];
  let inDropped = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (MAIL_HEADER_RE.test(part)) {
      kept.push(...parts.slice(i));
      break;
    }
    if (SYSTEM_NOTICE_RE.test(part)) inDropped = false;
    const match = TASK_TAG_START_RE.exec(part);
    if (match) {
      if (NON_ASSIGNMENT_TASK_LINE_RE.test(part)) {
        inDropped = false;
        kept.push(part);
      } else if (taskIds.has(match[1])) {
        inDropped = true;
      } else {
        inDropped = false;
        kept.push(part);
      }
    } else if (!inDropped) {
      kept.push(part);
    }
  }
  return kept.length > 0 ? kept.join('\n\n') : null;
}

/** Strip queued task assignment blocks for any task id in `taskIds` while
 *  preserving non-assignment task notices and all other mail. */
export function stripTaskAssignments(text: string, taskIds: ReadonlySet<string>): string | null {
  if (taskIds.size === 0) return text;
  const merged = parseMergedMessages(text);
  if (merged) {
    const kept = merged
      .map((part) => stripSingleAssignments(part, taskIds))
      .filter((part): part is string => part !== null);
    if (kept.length === 0) return null;
    return formatMergedMessages(kept);
  }
  return stripSingleAssignments(text, taskIds);
}

/** True when a mailbox queue already contains a task dispatch paragraph for
 *  `taskId` (not a status notice or mail body), so restore must not requeue
 *  and double-dispatch that task. */
export function hasQueuedTaskAssignment(
  queue: readonly string[] | undefined,
  taskId: string,
): boolean {
  if (!queue?.length) return false;
  const prefix = `[task:${taskId}] `;
  const checkEntry = (entry: string): boolean => {
    const merged = parseMergedMessages(entry);
    if (merged) return merged.some(checkEntry);
    for (const part of entry.split('\n\n')) {
      if (/^\[message from [^\]]+\] subject: /.test(part)) break;
      if (part.startsWith(prefix) && !NON_ASSIGNMENT_TASK_LINE_RE.test(part)) return true;
    }
    return false;
  };
  return queue.some(checkEntry);
}

/** Put checkpointed 'running' tasks back to 'ready' when their assignee starts
 *  a fresh session (not resumed) and does not already have the task's dispatch
 *  queued in its mailbox. */
export function requeueUnassignedRunningTasks(
  dag: TaskDag,
  checkpoint: OrgCheckpoint,
  freshSessions: boolean,
): void {
  for (const task of dag.all()) {
    if (task.status !== 'running') continue;
    const roleState = checkpoint.roleState[task.assignee];
    if (!freshSessions && roleState?.sessionId) continue;
    if (hasQueuedTaskAssignment(roleState?.mailboxQueue, task.id)) continue;
    dag.requeue(task.id);
  }
}

/** Prepare a checkpointed role for a boss-crash restart: every role starts a
 *  fresh session, crashed workers are revived with an empty mailbox (their
 *  unread mail was already reported to the coordinator on crash), and the
 *  coordinator is revived with stale kickoff and system lines removed. */
export function prepareBossRestartRole(
  roleId: string,
  bossRoleId: string,
  roleState: RoleCheckpoint,
  inMemoryOrigins?: Record<string, QueuedOrigin>,
): { roleState: RoleCheckpoint; mailboxOrigins?: Record<string, QueuedOrigin> } {
  const fresh: RoleCheckpoint = {
    ...roleState,
    sessionId: undefined,
    sessionTotals: undefined,
  };
  if (roleId !== bossRoleId) {
    if (
      roleState.status === 'crashed' ||
      (roleState.mailboxClosed && !isRecoverableCloseReason(roleState.mailboxCloseReason))
    ) {
      return {
        roleState: {
          ...fresh,
          status: 'stopped',
          mailboxClosed: false,
          mailboxCloseReason: undefined,
          error: undefined,
          mailboxQueue: [],
        },
      };
    }
    return { roleState: fresh, mailboxOrigins: inMemoryOrigins };
  }
  const keptQueue: string[] = [];
  let keptOrigins: Record<string, QueuedOrigin> | undefined;
  for (let i = 0; i < roleState.mailboxQueue.length; i++) {
    const msg = roleState.mailboxQueue[i];
    if (STALE_BOSS_MAIL_RE.test(msg)) continue;
    const origin = inMemoryOrigins?.[String(i)];
    if (origin) (keptOrigins ??= {})[String(keptQueue.length)] = origin;
    keptQueue.push(msg);
  }
  return {
    roleState: {
      ...fresh,
      status: 'stopped',
      mailboxClosed: false,
      mailboxCloseReason: undefined,
      error: undefined,
      mailboxQueue: keptQueue,
    },
    mailboxOrigins: keptOrigins,
  };
}

function formatOpenTasksBlock(dag: TaskDag | undefined): string {
  if (!dag) return '';
  const open = openTasksOf(dag.all());
  if (open.length === 0) return '';
  const byId = new Map(dag.all().map((t) => [t.id, t]));
  const lines = open.map((t) => {
    const brief = byId.get(t.id)?.brief;
    const suffix = brief ? ` — ${brief.slice(0, 120)}` : '';
    return `- ${t.id} [${t.status}] (${t.assignee}): ${t.title}${suffix}`;
  });
  return (
    `\n\nThese tasks were restored from the checkpoint:\n${lines.join('\n')}\n` +
    `Ready tasks have been dispatched; inspect org_tasks before creating duplicates.`
  );
}

/** Push the initial coordinator kickoff (resume, boss restart, or fresh start)
 *  and emit the corresponding org status event on the bus. */
export function deliverStartKickoff(opts: {
  root: string;
  name: string;
  run: string;
  goal: string;
  running: RunningOrg;
  bossId: string;
  agentCount: number;
  resume?: boolean;
  bossRestart?: boolean;
}): void {
  const { root, name, run, goal, running, bossId, agentCount, resume, bossRestart } = opts;
  const bossMailbox = running.agents.get(bossId)?.mailbox;
  if (bossRestart) {
    const kickoff =
      `Org "${name}" started (run ${run}) after coordinator restart.\nGoal: ${goal}\n` +
      `Outstanding tasks and role states have been restored from checkpoint. Continue coordinating your team.` +
      formatOpenTasksBlock(running.taskDag);
    bossMailbox?.prepend([kickoff]);
    running.bus.emit({
      type: 'status',
      msg: `org restarted from checkpoint (${run})`,
      data: { goal },
    });
  } else if (resume) {
    if (bossMailbox?.serialize().queue.length === 0) {
      bossMailbox.push(
        `Org "${name}" resumed from checkpoint (run ${run}).\nGoal: ${goal}\n` +
          `Outstanding tasks and role states have been restored. Continue coordinating your team.`,
      );
    }
    running.bus.emit({
      type: 'status',
      msg: `org resumed from checkpoint (${run})`,
      data: { goal },
    });
  } else {
    bossMailbox?.push(buildStartKickoff(root, name, run, goal));
    running.bus.emit({
      type: 'status',
      msg: `org started (${agentCount} agents)`,
      data: { goal },
    });
  }
}

/** Build the fresh-start kickoff message for the coordinator, including the
 *  cross-run previous-run summary. */
export function buildStartKickoff(root: string, name: string, run: string, goal: string): string {
  const prev = readHistory(root, name).at(-1);
  const prevBrief = prev
    ? `\n\nPrevious run (${prev.run}${prev.endedAt ? `, ${new Date(prev.endedAt).toISOString()}` : ''}): ` +
      (prev.outcome
        ? `outcome "${prev.outcome.status}" — ${prev.outcome.summary}`
        : `no recorded outcome (${prev.messages} messages, ${prev.assets.length} assets${prev.crashes.length ? `, ${prev.crashes.length} crashed agent(s)` : ''})`) +
      `\nBuild on that work — do not redo what is already done.`
    : '';
  return (
    `Org "${name}" started (run ${run}).\nGoal: ${goal}\n` +
    `Coordinate your team via org_send. Only when the FULL goal above is achieved (or clearly can't be) — not merely "this batch of dispatched tasks finished" — record it with org_complete, then end your turn. ` +
    `If a batch finishes but the goal has more scope left, dispatch the next batch instead of ending the run.${prevBrief}`
  );
}
