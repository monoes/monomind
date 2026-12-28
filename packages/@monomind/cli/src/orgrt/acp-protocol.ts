// packages/@monomind/cli/src/orgrt/acp-protocol.ts
/**
 * Pure Agent Client Protocol (ACP) JSON-RPC 2.0 codec, command resolution,
 * tool-call normalization, and usage extraction.
 */

import { StringDecoder } from 'node:string_decoder';
import type { AcpRunArgs, AcpToolCallPayload, AcpUsageDelta, JsonRpcMessage } from './acp-types.js';
import type { AgentMessage } from './agent-runner-types.js';
import { canonicalTool } from './kimicode-runner-tools.js';
import { type ToolKind, toolKind } from './tool-kind.js';

type Raw = Record<string, unknown>;

export function asRecord(v: unknown): Raw {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {};
}

function finiteNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Line-buffered JSON-RPC 2.0 NDJSON decoder over stdout chunks. */
export class AcpJsonRpcDecoder {
  private buf = '';
  private readonly utf8 = new StringDecoder('utf8');

  feed(chunk: string | Buffer): JsonRpcMessage[] {
    this.buf += typeof chunk === 'string' ? chunk : this.utf8.write(chunk);
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    return this.parseLines(lines);
  }

  flush(): JsonRpcMessage[] {
    if (!this.buf.trim()) {
      this.buf = '';
      return [];
    }
    const line = this.buf;
    this.buf = '';
    return this.parseLines([line]);
  }

  private parseLines(lines: string[]): JsonRpcMessage[] {
    const out: JsonRpcMessage[] = [];
    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          out.push(parsed as JsonRpcMessage);
        }
      } catch {
        /* ignore non-JSON diagnostic noise on stdout */
      }
    }
    return out;
  }
}

/** Encode one JSON-RPC 2.0 frame terminated with LF. */
export function encodeJsonRpc(payload: Omit<JsonRpcMessage, 'jsonrpc'>): string {
  return `${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`;
}

/** Split a command string respecting single/double quotes without a shell. */
export function splitCommandString(input: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (const ch of input.trim()) {
    if (escape) {
      // A backslash only escapes quotes and spaces, so Windows paths survive.
      if (!/[\s"']/.test(ch)) current += '\\';
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        parts.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function normalizeCommandSpec(spec: unknown): { bin: string; argv: string[] } | undefined {
  let parts: string[] = [];
  if (typeof spec === 'string') {
    parts = splitCommandString(spec);
  } else if (Array.isArray(spec)) {
    if (!spec.every((item) => typeof item === 'string')) {
      throw new Error('AcpAgentRunner: invalid adapter_config.command — expected string array');
    }
    parts = spec.map((s) => s.trim()).filter(Boolean);
  } else {
    return undefined;
  }
  if (parts.length === 0) return undefined;
  if (parts.some((p) => p.includes('\0'))) {
    throw new Error('AcpAgentRunner: invalid adapter_config.command — NUL byte rejected');
  }
  return { bin: parts[0], argv: parts.slice(1) };
}

/** Resolve the ACP stdio executable and base arguments. */
export function resolveAcpCommand(
  configured: string | string[] | undefined,
  args: AcpRunArgs,
): { bin: string; argv: string[] } {
  const candidates: unknown[] = [
    args.acpCommand,
    args.extras?.acpCommand,
    args.extras?.command,
    configured,
    args.env.MONOMIND_ACP_COMMAND,
    args.env.ACP_CLI_BIN,
    process.env.MONOMIND_ACP_COMMAND,
    process.env.ACP_CLI_BIN,
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const resolved = normalizeCommandSpec(candidate);
    if (resolved) return resolved;
  }
  throw new Error(
    'AcpAgentRunner: no ACP agent command configured. Set role adapter_config.command ' +
      '(e.g. ["gemini", "--experimental-acp"]) or MONOMIND_ACP_COMMAND / ACP_CLI_BIN.',
  );
}

/** Map an ACP tool_call `kind` onto Monomind's normalized ToolKind. */
export function mapAcpKindToToolKind(acpKind: unknown, toolName?: string): ToolKind {
  switch (acpKind) {
    case 'read':
      return 'read';
    case 'edit':
      return 'edit';
    case 'delete':
    case 'move':
      return 'patch';
    case 'search':
      return 'search';
    case 'execute':
      return 'shell';
    case 'fetch':
      return 'web';
    default:
      return toolKind(toolName);
  }
}

const KIND_DEFAULT_TOOL: Record<string, string> = {
  execute: 'Bash',
  read: 'Read',
  edit: 'Edit',
  delete: 'Edit',
  move: 'Edit',
  search: 'Grep',
  fetch: 'WebFetch',
  think: 'Think',
};

/** Derive a concise tool name from an ACP toolCall payload. */
export function acpToolLabel(tc: Partial<AcpToolCallPayload> | undefined): string {
  const title = typeof tc?.title === 'string' ? tc.title.trim() : '';
  if (title) {
    const head = title.split(':')[0]?.trim();
    if (head) return head;
    return title;
  }
  if (typeof tc?.kind === 'string' && KIND_DEFAULT_TOOL[tc.kind]) {
    return KIND_DEFAULT_TOOL[tc.kind];
  }
  return 'unknown_tool';
}

function contentBlockText(block: unknown): string {
  if (typeof block === 'string') return block;
  const b = asRecord(block);
  if (typeof b.text === 'string') return b.text;
  if (b.type === 'content' && b.content) return contentBlockText(b.content);
  if (b.type === 'diff' && typeof b.path === 'string') return `diff: ${b.path}`;
  if (b.type === 'terminal' && typeof b.terminalId === 'string') return `terminal: ${b.terminalId}`;
  return '';
}

/** Extract readable tool output text and optional shell exit code. */
export function extractAcpToolOutput(
  rawOutput: unknown,
  content: unknown,
): { text: string; exitCode?: number } {
  let exitCode: number | undefined;
  if (rawOutput !== undefined && rawOutput !== null) {
    if (typeof rawOutput === 'string') return { text: rawOutput };
    const r = asRecord(rawOutput);
    exitCode = finiteNum(r.exitCode) ?? finiteNum(r.exit_code);
    for (const key of ['error', 'output', 'stdout', 'text', 'result']) {
      if (typeof r[key] === 'string' && r[key]) {
        return { text: r[key] as string, exitCode };
      }
    }
    if (Array.isArray(rawOutput)) {
      const joined = rawOutput.map(contentBlockText).filter(Boolean).join('\n');
      if (joined) return { text: joined, exitCode };
    }
    return { text: JSON.stringify(rawOutput), exitCode };
  }
  if (Array.isArray(content)) {
    const joined = content.map(contentBlockText).filter(Boolean).join('\n');
    return { text: joined, exitCode };
  }
  if (content !== undefined && content !== null) {
    const text = contentBlockText(content);
    return { text: text || JSON.stringify(content), exitCode };
  }
  return { text: '', exitCode };
}

/** Pair ACP `tool_call` starts and terminal `tool_call_update` ends by toolCallId. */
export class AcpToolTracker {
  private open = new Map<string, { name: string; kind: ToolKind; startedAt: number }>();
  private closed = new Set<string>();
  private seen = new Map<string, AcpToolCallPayload>();

  /** Fold a partial ToolCallUpdate over what this call said before. */
  merge(tc: Partial<AcpToolCallPayload> & { toolCallId: string }): AcpToolCallPayload {
    const given = Object.entries(tc).filter(([, v]) => v !== undefined && v !== null);
    const all = { ...this.seen.get(tc.toolCallId), ...Object.fromEntries(given) };
    this.seen.set(tc.toolCallId, all as AcpToolCallPayload);
    return all as AcpToolCallPayload;
  }

  start(tc: AcpToolCallPayload, sessionId?: string): AgentMessage | null {
    const id = tc.toolCallId;
    if (!id || this.open.has(id) || this.closed.has(id)) return null;
    const name = acpToolLabel(tc);
    const kind = mapAcpKindToToolKind(tc.kind, name);
    const raw = asRecord(tc.rawInput);
    const canonical = canonicalTool(name, tc.rawInput);
    const input = Object.keys(canonical.input).length > 0 ? canonical.input : raw;
    this.open.set(id, { name, kind, startedAt: Date.now() });
    return {
      type: 'tool_use',
      session_id: sessionId,
      text: tc.title || name,
      tool_use_id: id,
      tool: name,
      input,
      kind,
      parent_tool_use_id: tc.parentToolCallId ?? null,
    };
  }

  end(tc: AcpToolCallPayload, sessionId?: string, denied = false): AgentMessage[] {
    const id = tc.toolCallId;
    if (!id || this.closed.has(id)) return [];
    const out: AgentMessage[] = [];
    if (!this.open.has(id)) {
      const synth = this.start(tc, sessionId);
      if (synth) out.push(synth);
    }
    const call = this.open.get(id);
    if (!call) return out;
    this.open.delete(id);
    this.closed.add(id);

    const isError = denied || tc.status === 'failed' || tc.status === 'cancelled';
    const { text, exitCode } = extractAcpToolOutput(tc.rawOutput, tc.content);
    out.push({
      type: 'tool_result',
      session_id: sessionId,
      tool_use_id: id,
      tool: call.name,
      is_error: isError,
      text: text || (denied ? 'permission denied' : ''),
      duration_ms: Date.now() - call.startedAt,
      ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
      ...(denied ? { denied: true } : {}),
    });
    return out;
  }

  hasOpen(id: string): boolean {
    return this.open.has(id);
  }

  /** Close every still-open tool call so cancelled/aborted turns still pair
   *  each yielded tool_use with a terminal tool_result. */
  flush(sessionId?: string, reason = 'cancelled'): AgentMessage[] {
    const out: AgentMessage[] = [];
    for (const [id, call] of this.open) {
      this.closed.add(id);
      out.push({
        type: 'tool_result',
        session_id: sessionId,
        tool_use_id: id,
        tool: call.name,
        is_error: true,
        text: reason,
        duration_ms: Date.now() - call.startedAt,
      });
    }
    this.open.clear();
    return out;
  }
}

/** Resolve the ACP `configId` for model selection from `session/new` or
 *  `session/load` result's `configOptions`. Returns `null` when the agent did
 *  not advertise `configOptions` or omitted a model selector, so agents
 *  without model config never receive an unsupported request. */
export function resolveAcpModelConfigId(sessionResult: unknown): string | null {
  const res = asRecord(sessionResult);
  if (!Array.isArray(res.configOptions)) return null;
  for (const entry of res.configOptions) {
    const opt = asRecord(entry);
    const id = typeof opt.id === 'string' && opt.id ? opt.id : undefined;
    if (!id) continue;
    if (opt.category === 'model' || id === 'model') return id;
  }
  return null;
}

/** Whether a parsed ACP usage payload carries any token-count field (as
 *  opposed to cost-only notifications). */
export function hasAcpTokenUsage(delta: AcpUsageDelta | undefined): boolean {
  return (
    delta !== undefined &&
    (delta.input_tokens !== undefined ||
      delta.output_tokens !== undefined ||
      delta.cache_read_input_tokens !== undefined ||
      delta.cache_creation_input_tokens !== undefined)
  );
}

export interface AcpTokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Add an ACP usage delta into a running token totals bucket. */
export function addAcpUsage(acc: AcpTokenTotals, delta: AcpUsageDelta | undefined): void {
  if (!delta) return;
  acc.input += delta.input_tokens ?? 0;
  acc.output += delta.output_tokens ?? 0;
  acc.cacheRead += delta.cache_read_input_tokens ?? 0;
  acc.cacheWrite += delta.cache_creation_input_tokens ?? 0;
}

/** Parse token usage and cost from ACP `session/prompt` results or `usage_update` notifications. */
export function parseAcpUsage(raw: unknown): AcpUsageDelta | undefined {
  const u = asRecord(raw);
  const nested = 'usage' in u ? asRecord(u.usage) : u;
  const input =
    finiteNum(nested.inputTokens) ?? finiteNum(nested.input_tokens) ?? finiteNum(u.inputTokens);
  const output =
    finiteNum(nested.outputTokens) ?? finiteNum(nested.output_tokens) ?? finiteNum(u.outputTokens);
  const cacheRead =
    finiteNum(nested.cachedReadTokens) ??
    finiteNum(nested.cacheReadTokens) ??
    finiteNum(nested.cache_read_input_tokens);
  const cacheWrite =
    finiteNum(nested.cachedWriteTokens) ??
    finiteNum(nested.cacheWriteTokens) ??
    finiteNum(nested.cache_creation_input_tokens);
  const costObj = asRecord(nested.cost ?? u.cost);
  const costUsd =
    finiteNum(costObj.amount) ??
    finiteNum(nested.costUsd) ??
    finiteNum(nested.totalCostUsd) ??
    finiteNum(nested.cost_usd) ??
    finiteNum(u.cost_usd);

  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_creation_input_tokens: cacheWrite } : {}),
    ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
  };
}

/** Map ACP `stopReason` onto AgentMessage `result.subtype` + `is_error`. */
export function mapAcpStopReason(stopReason: unknown): { subtype: string; isError: boolean } {
  const s = typeof stopReason === 'string' ? stopReason : 'end_turn';
  switch (s) {
    case 'end_turn':
      return { subtype: 'success', isError: false };
    case 'max_tokens':
    case 'max_turn_requests':
      return { subtype: 'error_max_turns', isError: false };
    case 'cancelled':
      return { subtype: 'interrupted', isError: false };
    case 'refusal':
      return { subtype: 'error_refusal', isError: true };
    case 'error':
      return { subtype: 'error', isError: true };
    default:
      return { subtype: s || 'success', isError: false };
  }
}
