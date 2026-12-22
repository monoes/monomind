// packages/@monomind/cli/src/orgrt/acp-bus.ts
/**
 * Maps ACP session, turn, tool, approval, and auxiliary notifications onto OrgBus.
 * Safe no-op when no OrgBus is attached (e.g. standalone `agent exec` turns).
 */

import type { OrgBus } from './bus.js';

export class AcpBusBridge {
  constructor(
    private readonly bus: OrgBus | undefined,
    private readonly roleId: string,
  ) {}

  session(
    phase: 'initialized' | 'created' | 'loaded' | 'cancelled',
    data: Record<string, unknown>,
  ): void {
    if (!this.bus) return;
    const sid = typeof data.sessionId === 'string' ? ` (${data.sessionId})` : '';
    this.bus.emit({
      type: 'status',
      from: this.roleId,
      reason: 'acp-session',
      msg: `ACP session ${phase}${sid}`,
      data: { phase, ...data },
    });
  }

  turn(phase: 'start' | 'end', data: Record<string, unknown>): void {
    if (!this.bus) return;
    const stop = typeof data.stopReason === 'string' ? ` (${data.stopReason})` : '';
    this.bus.emit({
      type: 'status',
      from: this.roleId,
      reason: 'acp-turn',
      msg: `ACP turn ${phase}${stop}`,
      data: { phase, ...data },
    });
  }

  toolStart(info: {
    id: string;
    tool: string;
    kind?: string;
    input?: Record<string, unknown>;
    sessionId?: string;
  }): void {
    if (!this.bus) return;
    this.bus.emit({
      type: 'tool_activity',
      from: this.roleId,
      tool: info.tool,
      msg: `ACP tool start: ${info.tool}`,
      data: {
        phase: 'start',
        call_id: info.id,
        kind: info.kind,
        input: info.input,
        ...(info.sessionId ? { session_id: info.sessionId } : {}),
      },
    });
  }

  toolEnd(info: {
    id: string;
    tool: string;
    isError: boolean;
    denied?: boolean;
    durationMs?: number;
    sessionId?: string;
  }): void {
    if (!this.bus) return;
    this.bus.emit({
      type: 'tool_activity',
      from: this.roleId,
      tool: info.tool,
      msg: `ACP tool ${info.denied ? 'denied' : info.isError ? 'failed' : 'completed'}: ${info.tool}`,
      data: {
        phase: 'end',
        call_id: info.id,
        ok: !info.isError,
        ...(info.denied ? { denied: true } : {}),
        ...(typeof info.durationMs === 'number' ? { duration_ms: info.durationMs } : {}),
        ...(info.sessionId ? { session_id: info.sessionId } : {}),
      },
    });
  }

  approval(info: {
    tool: string;
    allowed: boolean;
    callId?: string;
    optionId?: string;
    optionKind?: string;
    reason?: string;
  }): void {
    if (!this.bus) return;
    this.bus.emit({
      type: 'tool',
      from: this.roleId,
      tool: info.tool,
      decision: info.allowed ? 'allow' : 'deny',
      ...(info.reason ? { reason: info.reason } : {}),
      msg: `ACP permission ${info.allowed ? 'allowed' : 'denied'}: ${info.tool}${info.reason ? ` (${info.reason})` : ''}`,
      data: {
        acp_permission: true,
        ...(info.callId ? { call_id: info.callId } : {}),
        ...(info.optionId ? { option_id: info.optionId } : {}),
        ...(info.optionKind ? { option_kind: info.optionKind } : {}),
      },
    });
  }

  update(kind: 'plan' | 'mode' | 'state', data: Record<string, unknown>): void {
    if (!this.bus) return;
    this.bus.emit({
      type: 'status',
      from: this.roleId,
      reason: `acp-${kind}`,
      msg: `ACP ${kind} update`,
      data,
    });
  }
}
