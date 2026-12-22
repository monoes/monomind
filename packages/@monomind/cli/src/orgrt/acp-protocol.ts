// packages/@monomind/cli/src/orgrt/acp-protocol.ts
/**
 * Pure Agent Client Protocol (ACP) JSON-RPC 2.0 codec, command resolution,
 * tool-call normalization, usage extraction, and permission evaluation.
 */

import type {
  AcpPermissionOption,
  AcpPermissionOutcome,
  AcpPermissionRequest,
  AcpRunArgs,
  AcpToolCallPayload,
  AcpUsageDelta,
  JsonRpcMessage,
} from './acp-types.js';
import type { AgentMessage, AgentRunArgs } from './agent-runner-types.js';
import { canonicalTool } from './kimicode-runner-tools.js';
import { type ToolKind, toolKind } from './tool-kind.js';

type Raw = Record<string, unknown>;

function asRecord(v: unknown): Raw {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {};
}

function finiteNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Line-buffered JSON-RPC 2.0 NDJSON decoder over stdout chunks. */
export class AcpJsonRpcDecoder {
  private buf = '';

  feed(chunk: string): JsonRpcMessage[] {
    this.buf += chunk;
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
function splitCommandString(input: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (const ch of input.trim()) {
    if (escape) {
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

const READ_ONLY_ACP_KINDS = new Set(['read', 'search', 'think']);

function pickOption(
  options: AcpPermissionOption[],
  ...kinds: string[]
): AcpPermissionOption | undefined {
  for (const kind of kinds) {
    const found = options.find((o) => o.kind === kind);
    if (found) return found;
  }
  return undefined;
}

export interface EvaluatedAcpPermission {
  allowed: boolean;
  outcome: AcpPermissionOutcome;
  toolName: string;
  toolCallId?: string;
  optionId?: string;
  optionKind?: string;
  reason?: string;
}

/** Decide an ACP `session/request_permission` request via `access` / `canUseTool`. */
export async function evaluateAcpPermission(
  params: AcpPermissionRequest | Record<string, unknown> | undefined,
  args: Pick<AgentRunArgs, 'access' | 'canUseTool'>,
): Promise<EvaluatedAcpPermission> {
  const req = (params ?? {}) as AcpPermissionRequest;
  const options = Array.isArray(req.options) ? req.options : [];
  const tc = req.toolCall;
  const toolName = acpToolLabel(tc);
  const toolCallId = typeof tc?.toolCallId === 'string' ? tc.toolCallId : undefined;
  const rawInput = asRecord(tc?.rawInput);

  let allowed = false;
  let reason: string | undefined;
  let preferAlways = false;

  if (args.access === 'full') {
    allowed = true;
    preferAlways = true;
  } else if (args.canUseTool) {
    const decision = await args.canUseTool(toolName, rawInput, { toolUseId: toolCallId });
    if (decision === true) {
      allowed = true;
    } else if (decision && typeof decision === 'object' && 'behavior' in decision) {
      const d = decision as { behavior: string; message?: string };
      allowed = d.behavior === 'allow';
      if (!allowed) reason = d.message ?? 'denied by policy';
    } else {
      allowed = false;
      reason = 'denied by policy';
    }
  } else {
    allowed = typeof tc?.kind === 'string' && READ_ONLY_ACP_KINDS.has(tc.kind);
    if (!allowed) reason = `scoped ACP mode denied "${toolName}"`;
  }

  const chosen = allowed
    ? preferAlways
      ? pickOption(options, 'allow_always', 'allow_once')
      : pickOption(options, 'allow_once', 'allow_always')
    : pickOption(options, 'reject_once', 'reject_always');

  const finalAllowed = allowed && chosen !== undefined;
  return {
    allowed: finalAllowed,
    outcome: chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' },
    toolName,
    toolCallId,
    optionId: chosen?.optionId,
    optionKind: chosen?.kind,
    ...(reason ? { reason } : {}),
  };
}
