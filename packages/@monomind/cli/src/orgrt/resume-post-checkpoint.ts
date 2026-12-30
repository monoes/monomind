// packages/@monomind/cli/src/orgrt/resume-post-checkpoint.ts
// Reads bus.jsonl on resume to identify tool calls that already ran after the
// restored checkpoint, and builds per-role replay notices (at-least-once resume).

import { OrgBus } from './bus.js';
import type { OrgCheckpoint } from './checkpoint.js';
import type { RunningOrg } from './daemon-types.js';
import type { BusEvent } from './types.js';

const MAX_REPORTED_CALLS = 50;
const MAX_INPUT_SUMMARY_CHARS = 240;

function formatInputSummary(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    return trimmed.length > MAX_INPUT_SUMMARY_CHARS
      ? `${trimmed.slice(0, MAX_INPUT_SUMMARY_CHARS)}…`
      : trimmed;
  }
  if (raw && typeof raw === 'object' && Object.keys(raw as Record<string, unknown>).length > 0) {
    const json = JSON.stringify(raw);
    return json.length > MAX_INPUT_SUMMARY_CHARS
      ? `${json.slice(0, MAX_INPUT_SUMMARY_CHARS)}…`
      : json;
  }
  return undefined;
}

export interface PostCheckpointCall {
  callId?: string;
  tool: string;
  inputSummary?: string;
  ok?: boolean;
}

function eventsAfterCheckpoint(events: readonly BusEvent[], checkpoint: OrgCheckpoint): BusEvent[] {
  const checkpointMs = Date.parse(checkpoint.updated);
  if (Number.isNaN(checkpointMs)) return [];
  return events.filter((e) =>
    checkpoint.status === 'stopped' ? e.ts > checkpointMs : e.ts >= checkpointMs,
  );
}

/** Read `bus.jsonl` in `runDir` and return, per role id, every tool call that
 *  already ran after `checkpoint` was written. Denied calls are excluded. */
export function readPostCheckpointCalls(
  runDir: string,
  checkpoint: OrgCheckpoint,
): Map<string, PostCheckpointCall[]> {
  const after = eventsAfterCheckpoint(OrgBus.readHistory(runDir), checkpoint);
  const byRole = new Map<string, PostCheckpointCall[]>();
  const byCallId = new Map<string, PostCheckpointCall>();

  const listFor = (roleId: string): PostCheckpointCall[] => {
    let list = byRole.get(roleId);
    if (!list) {
      list = [];
      byRole.set(roleId, list);
    }
    return list;
  };

  for (const e of after) {
    if (!e.from) continue;
    const roleId = e.from;
    const data = e.data ?? {};
    const callId = typeof data.call_id === 'string' ? data.call_id : undefined;
    const key = callId ? `${roleId}:${callId}` : undefined;

    if (e.type === 'tool') {
      if (e.decision !== 'allow' || !e.tool) continue;
      const inputSummary = formatInputSummary(data.input);
      const entry: PostCheckpointCall = {
        ...(callId ? { callId } : {}),
        tool: e.tool,
        ...(inputSummary ? { inputSummary } : {}),
      };
      listFor(roleId).push(entry);
      if (key) byCallId.set(key, entry);
    } else if (e.type === 'tool_result') {
      const ok = typeof data.ok === 'boolean' ? data.ok : undefined;
      const existing = key ? byCallId.get(key) : undefined;
      if (existing) {
        if (ok !== undefined) existing.ok = ok;
      } else if (e.tool) {
        const entry: PostCheckpointCall = {
          ...(callId ? { callId } : {}),
          tool: e.tool,
          ...(ok !== undefined ? { ok } : {}),
        };
        listFor(roleId).push(entry);
        if (key) byCallId.set(key, entry);
      }
    } else if (e.type === 'tool_activity') {
      if (data.denied === true) continue;
      const tool = e.tool ?? (typeof data.tool === 'string' ? data.tool : undefined);
      const phase = typeof data.phase === 'string' ? data.phase : undefined;
      const ok = phase === 'end' && typeof data.ok === 'boolean' ? data.ok : undefined;
      const inputSummary = formatInputSummary(data.summary ?? data.input);
      const existing = key ? byCallId.get(key) : undefined;
      if (existing) {
        if (ok !== undefined) existing.ok = ok;
        if (!existing.inputSummary && inputSummary) existing.inputSummary = inputSummary;
      } else if (tool) {
        const entry: PostCheckpointCall = {
          ...(callId ? { callId } : {}),
          tool,
          ...(inputSummary ? { inputSummary } : {}),
          ...(ok !== undefined ? { ok } : {}),
        };
        listFor(roleId).push(entry);
        if (key) byCallId.set(key, entry);
      }
    }
  }

  return byRole;
}

export function formatPostCheckpointNotice(calls: readonly PostCheckpointCall[]): string {
  const omitted = Math.max(0, calls.length - MAX_REPORTED_CALLS);
  const shown = omitted > 0 ? calls.slice(-MAX_REPORTED_CALLS) : calls;
  const lines = shown.map((c) => {
    const arg = c.inputSummary ? `(${c.inputSummary})` : '';
    const outcome = c.ok === true ? 'ok' : c.ok === false ? 'error' : 'outcome unrecorded';
    return `- ${c.tool}${arg} [${outcome}]`;
  });
  if (omitted > 0) {
    lines.unshift(`- ... ${omitted} earlier call(s) omitted (recorded in bus.jsonl)`);
  }
  return (
    `[system:resume-replay-notice] This run resumed from a checkpoint written before the previous daemon exited. ` +
    `Delivery and tool execution on resume are at-least-once — the following tool call(s) already ran after that checkpoint and may have already produced side effects (verify before repeating):\n` +
    lines.join('\n')
  );
}

export function buildPostCheckpointNotices(
  runDir: string,
  checkpoint: OrgCheckpoint,
): Map<string, string> {
  const notices = new Map<string, string>();
  for (const [roleId, calls] of readPostCheckpointCalls(runDir, checkpoint)) {
    if (calls.length > 0) notices.set(roleId, formatPostCheckpointNotice(calls));
  }
  return notices;
}

/** Attach any pending post-checkpoint replay notice to one role (when `roleId`
 *  is given) or every currently spawned role, removing delivered notices. */
export function applyPostCheckpointNotices(
  running: RunningOrg,
  notices: Map<string, string>,
  roleId?: string,
): void {
  const ids = roleId !== undefined ? [roleId] : [...notices.keys()];
  for (const id of ids) {
    const notice = notices.get(id);
    if (!notice) continue;
    const rt = running.agents.get(id);
    if (!rt || rt.mailbox.isClosed) continue;
    rt.mailbox.attachNextNotice(notice);
    notices.delete(id);
  }
}
