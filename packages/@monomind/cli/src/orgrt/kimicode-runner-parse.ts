// packages/@monomind/cli/src/orgrt/kimicode-runner-parse.ts
// Split out of kimicode-runner.ts (file-size sweep) — kimi stream-json wire
// format parsing and stderr fatal-error classification.
import { CONTEXT_LIMIT_RE } from './context-limit.js';
import { classifyProviderLimit } from './provider-limit.js';
import { TOOL_CALL_RE } from './tool-fence.js';

/**
 * One parsed kimi stream-json event, normalized for incremental streaming.
 *   - 'assistant': rawText is the full assistant text (fences intact) for
 *     end-of-turn tool-call parsing; text is the fence-stripped prose,
 *     present only when non-empty.
 *     `toolCalls` carries the native tool calls the same message started.
 *   - 'native':    a tool-call-only assistant message (`toolCalls`) or a
 *     tool result ({"role":"tool","tool_call_id",...} → `toolResult`) —
 *     forwarded by run() as rich tool_use/tool_result AgentMessages.
 *   - 'tool':      a {"role":"tool",...} event with no call id — forwarded by
 *     run() as a `tool_use` liveness AgentMessage (see header).
 *   - 'meta':      any other event that only carries a session id.
 */
export interface KimiStreamEvent {
  kind: 'assistant' | 'native' | 'tool' | 'meta';
  text?: string;
  rawText?: string;
  toolName?: string;
  toolCalls?: Array<{ id: string; name: string; input: unknown }>;
  toolResult?: { id: string; output: unknown };
  sessionId?: string;
}

/** OpenAI-style `tool_calls` on a kimi assistant message (kimi-code 2.x
 *  PromptJsonWriter: {type:'function', id, function:{name, arguments}},
 *  `arguments` a JSON string). */
function parseToolCallsField(v: unknown): Array<{ id: string; name: string; input: unknown }> {
  if (!Array.isArray(v)) return [];
  const out: Array<{ id: string; name: string; input: unknown }> = [];
  for (const c of v) {
    const call = c as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
    if (typeof call?.id !== 'string' || typeof call.function?.name !== 'string') continue;
    out.push({ id: call.id, name: call.function.name, input: call.function.arguments ?? {} });
  }
  return out;
}

/**
 * Parse ONE kimi stream-json line into a normalized event (null for blank,
 * non-JSON, or content-free lines). Exported for unit tests — this encodes
 * the wire format verified against kimi 0.29.2, and a CLI format change
 * should fail loudly in CI, not silently starve an org at runtime.
 *
 * Real shapes (verified):
 *   {"role":"assistant","content":"..."}                 — reply text
 *   {"role":"assistant","content":[{"type":"text",...}]} — block form
 *   {"role":"meta","type":"session.resume_hint",session_id} — resume hint
 *   {"role":"tool","content":"Bash(ls ...)"}             — tool progress
 * kimi-code 2.x stream-json (read from its PromptJsonWriter, not live —
 * no kimi install here) adds the call/result pairing:
 *   {"role":"assistant","content":...,"tool_calls":[{id,function:{name,arguments}}]}
 *   {"role":"tool","tool_call_id":"...","content":"<output>"}
 */
export function parseStreamJsonLine(line: string): KimiStreamEvent | null {
  const t = line.trim();
  if (!t?.startsWith('{')) return null;
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(t) as Record<string, unknown>;
  } catch {
    return null;
  }

  // Capture the session id from ANY event that carries it — resume needs it
  // on the next turn.
  const sid = (ev.session_id ??
    ev.sessionId ??
    (ev.session as Record<string, unknown> | undefined)?.id) as string | undefined;
  const sessionId = sid && typeof sid === 'string' ? sid : undefined;

  const role = (ev.role ?? ev.type) as string | undefined;
  if (role === 'assistant') {
    const content = ev.content ?? (ev.message as Record<string, unknown> | undefined)?.content;
    let text = '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .filter((b: Record<string, unknown>) => b?.type === 'text')
        .map((b: Record<string, unknown>) => String(b.text ?? ''))
        .join('\n');
    } else if (typeof ev.text === 'string') {
      text = ev.text;
    }
    const toolCalls = parseToolCallsField(ev.tool_calls);
    if (text) {
      const stripped = text.replace(TOOL_CALL_RE, '').trim();
      return {
        kind: 'assistant',
        rawText: text,
        text: stripped || undefined,
        sessionId,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      };
    }
    if (toolCalls.length > 0) return { kind: 'native', toolCalls, sessionId };
  } else if (role === 'tool') {
    if (typeof ev.tool_call_id === 'string') {
      return { kind: 'native', toolResult: { id: ev.tool_call_id, output: ev.content }, sessionId };
    }
    return { kind: 'tool', toolName: describeToolEvent(ev), sessionId };
  }
  // Meta/unknown events matter only when they carry a session id.
  return sessionId ? { kind: 'meta', sessionId } : null;
}

/** Short human-readable label for a {"role":"tool",...} progress event —
 *  used only as liveness text (never parsed, never shown as chat). */
function describeToolEvent(ev: Record<string, unknown>): string {
  const content = ev.content ?? (ev.message as Record<string, unknown> | undefined)?.content;
  let label: string | undefined;
  if (typeof content === 'string') label = content;
  else if (typeof ev.name === 'string') label = ev.name;
  else if (typeof ev.tool_name === 'string') label = ev.tool_name;
  else if (typeof ev.tool === 'string') label = ev.tool;
  else if (content !== undefined) label = JSON.stringify(content);
  return (label ?? 'tool activity').slice(0, 200);
}

/**
 * Parse kimi stream-json lines into normalized texts + session id.
 * Batch convenience wrapper over parseStreamJsonLine, kept for callers/tests
 * that parse a completed turn's output; the runner itself streams per line.
 */
export function parseStreamJsonLines(lines: string[]): {
  texts: string[];
  rawTexts: string[];
  sessionId?: string;
} {
  const texts: string[] = [];
  const rawTexts: string[] = [];
  let sessionId: string | undefined;

  for (const line of lines) {
    const ev = parseStreamJsonLine(line);
    if (!ev) continue;
    if (ev.sessionId) sessionId = ev.sessionId;
    if (ev.kind === 'assistant' && ev.rawText !== undefined) {
      rawTexts.push(ev.rawText);
      if (ev.text) texts.push(ev.text);
    }
  }
  return { texts, rawTexts, sessionId };
}

/** Scan stderr for session_id events. Kimi 0.33+ emits session.resume_hint on
 *  stderr (not stdout) in stream-json mode; the stdout parser captures session_id
 *  from assistant events, but if kimi emits it ONLY on stderr we'd miss it and
 *  fall back to a cold session on every turn. This defensive scan catches it
 *  regardless of which stream kimi writes it to. */
export function extractStderrSessionId(stderr: string): string | undefined {
  let sessionId: string | undefined;
  for (const line of stderr.split('\n')) {
    const t = line.trim();
    if (!t?.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t) as Record<string, unknown>;
      const sid = (ev.session_id ?? ev.sessionId) as string | undefined;
      if (sid && typeof sid === 'string') sessionId = sid;
    } catch {
      /* not JSON, skip */
    }
  }
  return sessionId;
}

/** Marker after which attached stdout / model prose is never classified. */
const UNCLASSIFIED_TAIL = '\n[output below is not classified]\n';

function classifiedHead(text: string): string {
  const i = text.indexOf(UNCLASSIFIED_TAIL);
  return i === -1 ? text : text.slice(0, i);
}

/** Whole HTTP 401/403 status codes only — never digits inside another number,
 *  IP/URL address, or port. */
const AUTH_STATUS_RE =
  /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|(?:status(?:\s+code)?|error(?:\s+code)?|code|got|returned)\s*[:=]?\s*)(?:401|403)\b(?![.\d])|(?<![\w.:/-])(?:401\s*(?:Unauthorized\b|—|-|:\s)|403\s*(?:Forbidden\b|—|-|:\s))|\(\s*(?:HTTP\s+)?(?:401|403)\s*\)|"(?:code|status|statusCode)"\s*:\s*(?:401|403)\b(?![.\d])/i;

const AUTH_STDERR_RE = /\bauth_error\b/i;

/** An expired token, session or login gets normal restarts first so the
 *  runtime has a chance to refresh it before giving up. */
const EXPIRED_AUTH_RE =
  /\b(?:(?:oauth|access|auth(?:entication)?|bearer|id|refresh|session|jwt)[-_ ]+)?tokens?\s+(?:has\s+|have\s+|is\s+)?expired\b|\btoken[_-]expired\b|\bjwt\s+expired\b|\bcredentials?[_ -](?:have\s+|has\s+)?expired\b|\b(?:login|session)\s+(?:has\s+)?expired\b/i;

/** Outage, disconnect, overload, timeout, or network signals make a message a
 *  passing failure rather than a certain lasting login/config failure. */
const PASSING_CAUSE_RE =
  /\bstream disconnected\b|\bdisconnected before completion\b|\bconnection (?:closed|lost|reset|dropped|refused|aborted)\b|\breset by peer\b|\bbroken pipe\b|\bsocket hang up\b|\bunexpected eof\b|\bpremature close\b|\boutages?\b|\boverloaded\b|\boverload(?:_error)?\b|\bservice unavailable\b|\bbad gateway\b|\bgateway timeout\b|\binternal server error\b|\btemporar(?:y|ily)\s+(?:unavailable|failure|error|outage|overloaded|rate[-_ ]limited)\b|\btry again (?:later|shortly|in\s+\d|after\b|at\b)\b|\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE)\b|\btimed?\s*out\b|\btimeout\b|\bfetch failed\b|\bnetwork (?:error|failure)\b/i;

/** Certain, lasting login or missing-key failures of the runtime itself. */
const LASTING_LOGIN_RE =
  /\bnot (?:logged|signed) in\b|\bplease run \/login\b|\blog ?in required\b|\brun [`'"]?(?:claude|codex|kimi|agy|antigravity|grok|pi|qwen|crush|copilot|hermes)(?:\s+auth)?\s+login\b|\bmissing api key\b|\bno api key (?:found|configured|provided|set)\b|\bapi key (?:is )?(?:missing|not set|not found|not configured|required)\b|\b[A-Z][A-Z0-9_]*_(?:API_KEY|TOKEN)\b is not set\b|\bMISSING_CREDENTIAL\b|\bcredentials_not_configured\b|\bmissing bearer or basic authentication\b|\bno inference provider configured\b|\bno providers? configured\b|\bno api keys or providers found\b|\bprovider is not configured\b/i;

/** Certain, lasting invalid or revoked credential failures of the runtime itself. */
const LASTING_CREDENTIAL_RE =
  /\b(?:invalid|incorrect)[-_ ]api[-_ ]key\b|\binvalid x-api-key\b|\bapi[-_ ]key[-_ ]invalid\b|\bapi key (?:is )?(?:not valid|invalid)\b|\b(?:api[-_ ]?key|token|credential)s?\b[^\n]{0,40}\brevoked\b|\brevoked\b[^\n]{0,40}\b(?:api[-_ ]?key|token|credential)s?\b|\binvalid credentials\b|\binvalid[_ ]authentication(?:_error)?\b/i;

/** Known missing-executable / not-installed errors thrown by our runners. */
const KNOWN_MISSING_RUNTIME_RE =
  /\b(?:Antigravity|Codex|Copilot|Crush|Cline|Dsh|Grok|Hermes|KimiCode|Pi(?:Rpc)?|Qwen(?:Rpc)?|Aider)AgentRunner requires (?:the )?[^\n]{1,120} on PATH\b|VercelAgentRunner(?:: vendor "[^"]+")? requires the "[^"]+" package\b|\bClaude Code (?:executable|binary|CLI|native binary) not found\b|\bKilo --version could not verify the required CLI\b|^[a-z0-9_-]+ CLI not found(?:\s|—|$)/im;

/** Login or key text mentioning an MCP server, plugin, or tool is never a
 *  fatal runtime login failure. */
function isSubcomponentAuthText(clean: string): boolean {
  return /\bmcp\b|\bplugins?\b|\btools?\b/i.test(clean.replace(/\(tool round \d+\)/gi, ''));
}

export interface FatalErrorInfo {
  fatal: boolean;
  label?: string;
  /** A transient provider rate limit (429), not exhausted quota. */
  rateLimited?: boolean;
}

/** True only for the short list of certain fatal cases: the runtime's own
 *  executable is missing (spawn ENOENT or our runners' known not-installed
 *  error), the runtime itself says it is not logged in or the key is invalid
 *  or revoked, or our own refused-sandbox error. */
export function isOrgFatalError(err: unknown, message?: string): boolean {
  if ((err as { orgFatal?: boolean } | null)?.orgFatal === true) return true;
  if ((err as { noOrgRestart?: boolean } | null)?.noOrgRestart === true) return true;
  const errno = err as NodeJS.ErrnoException | null;
  if (
    typeof errno?.syscall === 'string' &&
    errno.syscall.startsWith('spawn') &&
    errno.code === 'ENOENT'
  ) {
    return true;
  }
  const raw = message ?? (err instanceof Error ? err.message : String(err ?? ''));
  const clean = classifiedHead(raw);
  if (KNOWN_MISSING_RUNTIME_RE.test(clean)) return true;
  if (EXPIRED_AUTH_RE.test(clean)) return false;
  if (PASSING_CAUSE_RE.test(clean)) return false;
  if (classifyProviderLimit(clean) !== undefined) return false;
  if (CONTEXT_LIMIT_RE.test(clean)) return false;
  if (isSubcomponentAuthText(clean)) return false;
  return LASTING_LOGIN_RE.test(clean) || LASTING_CREDENTIAL_RE.test(clean);
}

/** Classify a CLI turn's stderr: is this a fatal (non-retryable) failure? */
export function classifyStderr(stderrTail: string): FatalErrorInfo {
  const clean = classifiedHead(stderrTail);
  const subcomponent = isSubcomponentAuthText(clean);
  if (EXPIRED_AUTH_RE.test(clean)) {
    return AUTH_STDERR_RE.test(clean) || AUTH_STATUS_RE.test(clean)
      ? { fatal: false, label: 'authentication/permission error' }
      : { fatal: false };
  }
  if (
    !PASSING_CAUSE_RE.test(clean) &&
    !subcomponent &&
    (AUTH_STDERR_RE.test(clean) ||
      AUTH_STATUS_RE.test(clean) ||
      LASTING_LOGIN_RE.test(clean) ||
      LASTING_CREDENTIAL_RE.test(clean))
  ) {
    return { fatal: true, label: 'authentication/permission error' };
  }
  const limit = classifyProviderLimit(clean);
  if (limit === 'rate-limited')
    return { fatal: true, label: 'provider rate limit (429)', rateLimited: true };
  if (limit === 'quota') return { fatal: true, label: 'provider quota/billing limit' };
  return { fatal: false };
}
