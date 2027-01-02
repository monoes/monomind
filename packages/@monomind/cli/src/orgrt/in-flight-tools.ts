// packages/@monomind/cli/src/orgrt/in-flight-tools.ts
/**
 * Tracks correlated in-flight tool calls per role from OrgBus events so
 * lead-watch does not fire false "silent" alerts while a long tool call
 * (build, test suite) is actively running, while still knowing how long the
 * most recent still-running call has been active so a hard ceiling catches
 * hung tools without letting a long outer call (e.g. Agent) or parallel call
 * trigger a false alert during a newer inner tool call.
 *
 * Conservative by construction: only calls with a real correlation id
 * (`tool` allow + `call_id`, or `tool_activity` start + non-synthetic id) are
 * tracked; runtimes/tests that omit `call_id` or emit start-only synthetic
 * signals (`activity_N` with `input: null`) are untouched. Turn boundaries
 * (`usage`) and session lifecycle boundaries (`status`) clear any dangling
 * entries so a lost `tool_result` can never suppress alerts indefinitely.
 */
import type { BusEvent } from './types.js';

export interface InFlightTool {
  /** Awake timestamp (hostSleep.awake()) when the tool call started. */
  since: number;
  /** Tool name (e.g. 'Bash'). */
  tool: string;
}

const SESSION_CLEAR_REASONS = new Set([
  'session-error',
  'session-stopped',
  'agent-restart',
  'budget-exhausted',
]);

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export class InFlightToolTracker {
  private byRole = new Map<string, Map<string, InFlightTool>>();

  observe(e: BusEvent, stamp: number): void {
    const role = e.from;
    if (!role) return;
    if (e.type === 'usage') {
      this.byRole.delete(role);
      return;
    }
    if (e.type === 'status') {
      if (
        (e.reason && SESSION_CLEAR_REASONS.has(e.reason)) ||
        e.msg === 'session starting' ||
        e.msg === 'session ended'
      ) {
        this.byRole.delete(role);
      }
      return;
    }
    const data = (e.data ?? {}) as Record<string, unknown>;
    if (e.type === 'tool') {
      const callId = nonEmptyString(data.call_id);
      if (!callId) return;
      if (e.decision === 'allow') {
        this.start(role, callId, stamp, e.tool || 'tool');
      } else if (e.decision === 'deny') {
        this.finish(role, callId);
      }
      return;
    }
    if (e.type === 'tool_result') {
      const callId = nonEmptyString(data.call_id);
      if (callId) this.finish(role, callId);
      return;
    }
    if (e.type === 'tool_activity') {
      const id = nonEmptyString(data.call_id) ?? nonEmptyString(data.id);
      if (!id) return;
      if (data.phase === 'start') {
        // Start-only synthetic liveness signals (tool-activity.ts) never emit an end.
        if (data.input === null && /^activity_\d+$/.test(id)) return;
        const tool = nonEmptyString(data.name) ?? e.tool ?? 'tool';
        this.start(role, id, stamp, tool);
      } else if (data.phase === 'end') {
        this.finish(role, id);
      }
    }
  }

  /** The oldest still-running tool call for `role`, or undefined if none. */
  oldest(role: string): InFlightTool | undefined {
    const map = this.byRole.get(role);
    if (!map || map.size === 0) return undefined;
    let best: InFlightTool | undefined;
    for (const entry of map.values()) {
      if (!best || entry.since < best.since) best = entry;
    }
    return best;
  }

  /** The most recently started still-running tool call for `role`, or undefined if none. */
  newest(role: string): InFlightTool | undefined {
    const map = this.byRole.get(role);
    if (!map || map.size === 0) return undefined;
    let best: InFlightTool | undefined;
    for (const entry of map.values()) {
      if (!best || entry.since >= best.since) best = entry;
    }
    return best;
  }

  private start(role: string, id: string, since: number, tool: string): void {
    let map = this.byRole.get(role);
    if (!map) {
      map = new Map();
      this.byRole.set(role, map);
    }
    if (!map.has(id)) map.set(id, { since, tool });
  }

  private finish(role: string, id: string): void {
    const map = this.byRole.get(role);
    if (!map) return;
    map.delete(id);
    if (map.size === 0) this.byRole.delete(role);
  }
}
