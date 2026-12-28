// packages/@monomind/cli/src/orgrt/carried-tasks.ts
// Helpers for carrying open tasks, kickoff context, and undelivered worker mail
// across a boss crash auto-restart.

import type { RunningOrg } from './daemon-types.js';
import { openTasksOf } from './idle-deadline.js';
import { newMessageId, queueMessage } from './inbox.js';
import { Mailbox } from './mailbox.js';
import type { TaskReferences } from './packet.js';
import { readHistory } from './reporting.js';
import { type OrgTask, TaskDag } from './task-dag.js';

export interface CarriedTask {
  id: string;
  title: string;
  assignee: string;
  status: 'pending' | 'ready' | 'running' | 'blocked';
  brief?: string;
  deps?: string[];
  loadout?: string;
  references?: TaskReferences;
}

const ENVELOPE_RE = /^\[message from ([^\]]+)\] subject: ([^\n]*)\n\n([\s\S]*)$/;

/** Snapshot the non-terminal tasks of a DAG before a boss restart. */
export function collectCarriedTasks(dag: TaskDag | undefined): CarriedTask[] {
  if (!dag) return [];
  const byId = new Map(dag.all().map((t) => [t.id, t]));
  return openTasksOf(dag.all()).map((summary) => {
    const full = byId.get(summary.id);
    return {
      ...summary,
      ...(full?.brief ? { brief: full.brief } : {}),
      ...(full?.deps?.length ? { deps: [...full.deps] } : {}),
      ...(full?.loadout ? { loadout: full.loadout } : {}),
      ...(full?.references ? { references: full.references } : {}),
    };
  });
}

/** Seed a fresh run's TaskDag with tasks carried over from a crashed boss run.
 *  Drops already-satisfied dependencies that are not in the carried set and
 *  resets previously running tasks to ready (or pending if carried deps remain)
 *  so no task is left marked running with no live worker. */
export function seedCarriedTasks(tasks: readonly CarriedTask[] | undefined): TaskDag {
  if (!tasks || tasks.length === 0) return new TaskDag();
  const keptIds = new Set(tasks.map((t) => t.id));
  const now = Date.now();
  const rows: OrgTask[] = tasks.map((t) => {
    const deps = (t.deps ?? []).filter((d) => keptIds.has(d));
    const status = t.status === 'running' ? (deps.length > 0 ? 'pending' : 'ready') : t.status;
    return {
      id: t.id,
      title: t.title,
      assignee: t.assignee,
      deps,
      status,
      createdAt: now,
      ...(t.brief ? { brief: t.brief } : {}),
      ...(t.loadout ? { loadout: t.loadout } : {}),
      ...(t.references ? { references: t.references } : {}),
    };
  });
  return TaskDag.fromJSON(rows);
}

/** Format a short kickoff block listing tasks that were open when the previous
 *  run crashed so the restarted coordinator can inspect what exists first. */
export function formatCarriedTasksBlock(tasks: readonly CarriedTask[] | undefined): string {
  if (!tasks || tasks.length === 0) return '';
  const lines = tasks.map((t) => {
    const brief = t.brief ? ` — ${t.brief.slice(0, 120)}` : '';
    return `- ${t.id} [${t.status}] (${t.assignee}): ${t.title}${brief}`;
  });
  return (
    `\n\nThese tasks were open when the previous run crashed:\n${lines.join('\n')}\n` +
    `Check what exists first, then keep, update, or recreate the ones still needed.`
  );
}

/** Spool undelivered non-boss worker mailbox queues into inbox.jsonl before
 *  stopOrg tears the run down so the restarted run drains them. */
export function spoolWorkerMailboxes(
  root: string,
  name: string,
  old: RunningOrg | undefined,
): void {
  if (!old) return;
  for (const [roleId, runtime] of old.agents) {
    if (roleId === old.bossRoleId) continue;
    for (const text of runtime.mailbox.serialize().queue) {
      if (runtime.mailbox.isInternal(text) || text.startsWith(Mailbox.CONTINUE_PREFIX)) continue;
      const match = ENVELOPE_RE.exec(text);
      queueMessage(root, name, {
        fromQualified: match ? match[1] : 'runtime',
        toRole: roleId,
        subject: match ? match[2] : 'carried across boss restart',
        body: match ? match[3] : text,
        ts: Date.now(),
        messageId: newMessageId(),
      });
    }
  }
}

/** Push the initial coordinator kickoff (resume or fresh start) and emit the
 *  corresponding org status event on the bus. */
export function deliverStartKickoff(opts: {
  root: string;
  name: string;
  run: string;
  goal: string;
  running: RunningOrg;
  bossId: string;
  agentCount: number;
  resume?: boolean;
  carriedTasks?: readonly CarriedTask[];
}): void {
  const { root, name, run, goal, running, bossId, agentCount, resume, carriedTasks } = opts;
  const bossMailbox = running.agents.get(bossId)?.mailbox;
  if (resume) {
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
    bossMailbox?.push(buildStartKickoff(root, name, run, goal, carriedTasks));
    running.bus.emit({
      type: 'status',
      msg: `org started (${agentCount} agents)`,
      data: { goal },
    });
  }
}

/** Build the fresh-start kickoff message for the coordinator, including the
 *  cross-run previous-run summary and any open tasks carried across a crash. */
export function buildStartKickoff(
  root: string,
  name: string,
  run: string,
  goal: string,
  carriedTasks?: readonly CarriedTask[],
): string {
  const prev = readHistory(root, name).at(-1);
  const prevBrief = prev
    ? `\n\nPrevious run (${prev.run}${prev.endedAt ? `, ${new Date(prev.endedAt).toISOString()}` : ''}): ` +
      (prev.outcome
        ? `outcome "${prev.outcome.status}" — ${prev.outcome.summary}`
        : `no recorded outcome (${prev.messages} messages, ${prev.assets.length} assets${prev.crashes.length ? `, ${prev.crashes.length} crashed agent(s)` : ''})`) +
      `\nBuild on that work — do not redo what is already done.`
    : '';
  const carriedBlock = formatCarriedTasksBlock(carriedTasks);
  return (
    `Org "${name}" started (run ${run}).\nGoal: ${goal}\n` +
    `Coordinate your team via org_send. Only when the FULL goal above is achieved (or clearly can't be) — not merely "this batch of dispatched tasks finished" — record it with org_complete, then end your turn. ` +
    `If a batch finishes but the goal has more scope left, dispatch the next batch instead of ending the run.${prevBrief}${carriedBlock}`
  );
}
