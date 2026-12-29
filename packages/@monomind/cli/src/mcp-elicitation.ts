/**
 * Capability-gated MCP Elicitation (MCP 2025-11-25 / 2026-07-28 Form Mode).
 *
 * When a client advertises `capabilities.elicitation` (form mode) during
 * `initialize`, the stdio MCP server can send `elicitation/create` requests
 * for interactive flows:
 *   1. Answering pending org questions (`elicitPendingOrgQuestion`)
 *   2. Confirming destructive `knowledge_remove --purge` (`elicitKnowledgeRemovePurge`)
 *   3. Approving signed `org set` diffs (`elicitOrgSetDiffApproval`)
 *
 * When the client does not advertise elicitation (or no bidirectional request
 * sender is attached), every flow falls back cleanly to explicit CLI
 * instructions rather than hanging or performing unconfirmed destructive work.
 */

export interface JsonRpcServerRequest {
  jsonrpc: '2.0';
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export type SendJsonRpcRequest = (req: JsonRpcServerRequest) => void | Promise<void>;

export interface ElicitationFormParams {
  message: string;
  requestedSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ElicitationResponse {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

export interface ElicitationSessionContext {
  sessionId: string;
  sendRequest?: SendJsonRpcRequest;
  timeoutMs?: number;
}

const DEFAULT_ELICITATION_TIMEOUT_MS = 120_000;
const MAX_TRACKED_SESSIONS = 1_000;

const sessionElicitationSupport = new Map<string, boolean>();
let requestCounter = 0;

interface PendingElicitation {
  sessionId: string;
  resolve: (value: ElicitationResponse) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingRequests = new Map<string, PendingElicitation>();

/**
 * Determine whether client `initialize` capabilities advertise MCP Elicitation
 * Form Mode. Per MCP 2025-11-25+, `{ elicitation: {} }` and
 * `{ elicitation: { form: {} } }` both enable form mode; an explicit
 * `{ elicitation: { form: false } }` (e.g., URL-only client) disables it.
 */
export function supportsElicitationForm(capabilities: unknown): boolean {
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    return false;
  }
  const elicitation = (capabilities as Record<string, unknown>).elicitation;
  if (elicitation === true) return true;
  if (!elicitation || typeof elicitation !== 'object' || Array.isArray(elicitation)) {
    return false;
  }
  const form = (elicitation as Record<string, unknown>).form;
  return form !== false;
}

/** Record a session's elicitation capability from its `initialize` params. */
export function recordSessionElicitation(sessionId: string, capabilities: unknown): boolean {
  const supported = supportsElicitationForm(capabilities);
  if (sessionElicitationSupport.size >= MAX_TRACKED_SESSIONS) {
    const oldest = sessionElicitationSupport.keys().next().value;
    if (oldest !== undefined) sessionElicitationSupport.delete(oldest);
  }
  sessionElicitationSupport.set(sessionId, supported);
  return supported;
}

export function hasSessionElicitation(sessionId: string): boolean {
  return sessionElicitationSupport.get(sessionId) === true;
}

/** Clear capability state and cancel any in-flight elicitation requests for a session. */
export function clearSessionElicitation(sessionId: string): void {
  sessionElicitationSupport.delete(sessionId);
  for (const [id, entry] of pendingRequests.entries()) {
    if (entry.sessionId !== sessionId) continue;
    clearTimeout(entry.timer);
    pendingRequests.delete(id);
    entry.reject(new Error('MCP session closed during elicitation'));
  }
}

/**
 * Send a Form Mode `elicitation/create` request to the client and await its
 * JSON-RPC response.
 */
export async function requestFormElicitation(
  ctx: ElicitationSessionContext,
  params: ElicitationFormParams,
): Promise<ElicitationResponse> {
  if (!ctx.sendRequest) {
    throw new Error('Elicitation transport does not support server-initiated requests');
  }
  const id = `elicit-${++requestCounter}`;
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_ELICITATION_TIMEOUT_MS;

  const responsePromise = new Promise<ElicitationResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Elicitation request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    pendingRequests.set(id, { sessionId: ctx.sessionId, resolve, reject, timer });
  });

  try {
    await ctx.sendRequest({
      jsonrpc: '2.0',
      id,
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: params.message,
        requestedSchema: params.requestedSchema,
      },
    });
  } catch (err) {
    const entry = pendingRequests.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      pendingRequests.delete(id);
    }
    throw err;
  }

  return responsePromise;
}

/**
 * Match an incoming client JSON-RPC response to a pending `elicitation/create`
 * request. Returns `true` if the response was consumed.
 */
export function resolveElicitationResponse(
  sessionId: string,
  message: { id?: string | number; result?: unknown; error?: unknown },
): boolean {
  if (message.id === undefined) return false;
  const key = String(message.id);
  const entry = pendingRequests.get(key);
  if (!entry || entry.sessionId !== sessionId) return false;

  clearTimeout(entry.timer);
  pendingRequests.delete(key);

  if (message.error && typeof message.error === 'object') {
    const errMsg = (message.error as { message?: unknown }).message;
    entry.reject(new Error(typeof errMsg === 'string' ? errMsg : 'Elicitation request failed'));
    return true;
  }

  const raw = (message.result ?? {}) as Record<string, unknown>;
  const action =
    raw.action === 'accept' || raw.action === 'decline' || raw.action === 'cancel'
      ? raw.action
      : 'cancel';
  const content =
    raw.content && typeof raw.content === 'object' && !Array.isArray(raw.content)
      ? (raw.content as Record<string, unknown>)
      : undefined;
  entry.resolve({ action, ...(content ? { content } : {}) });
  return true;
}

function canElicit(ctx: ElicitationSessionContext): boolean {
  return hasSessionElicitation(ctx.sessionId) && typeof ctx.sendRequest === 'function';
}

// ── Domain-specific Form Mode elicitation flows ─────────────────────────

export type OrgQuestionElicitationResult =
  | { status: 'answered'; answer: string }
  | { status: 'declined' | 'cancelled' }
  | { status: 'fallback'; cliCommand: string; message: string };

export async function elicitPendingOrgQuestion(
  ctx: ElicitationSessionContext,
  input: { org: string; questionId: string; role: string; question: string },
): Promise<OrgQuestionElicitationResult> {
  const cliCommand = `monomind org answer ${input.org} ${input.questionId} "<your answer>"`;
  if (!canElicit(ctx)) {
    return {
      status: 'fallback',
      cliCommand,
      message: `Client does not advertise capabilities.elicitation. Answer pending question ${input.questionId} for org "${input.org}" via CLI: ${cliCommand}`,
    };
  }
  const res = await requestFormElicitation(ctx, {
    message: `Org "${input.org}" (${input.role}) asks [${input.questionId}]: ${input.question}`,
    requestedSchema: {
      type: 'object',
      properties: {
        answer: {
          type: 'string',
          title: 'Answer',
          description: `Response to ${input.role}'s question`,
          minLength: 1,
        },
      },
      required: ['answer'],
    },
  });
  if (
    res.action === 'accept' &&
    typeof res.content?.answer === 'string' &&
    res.content.answer.trim()
  ) {
    return { status: 'answered', answer: res.content.answer.trim() };
  }
  return { status: res.action === 'decline' ? 'declined' : 'cancelled' };
}

/** The suggested command is pasted into a shell; its values come from a model. */
const shellArg = (s: string) => (/^[\w./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export type KnowledgeRemovePurgeResult =
  | { status: 'confirmed' }
  | { status: 'declined' | 'cancelled' }
  | { status: 'fallback'; cliCommand: string; message: string };

export async function elicitKnowledgeRemovePurge(
  ctx: ElicitationSessionContext,
  input: { path: string; scope?: string; global?: boolean },
): Promise<KnowledgeRemovePurgeResult> {
  const flags = [
    input.global ? '--global' : input.scope ? `--scope ${shellArg(input.scope)}` : '',
    '--purge',
  ]
    .filter(Boolean)
    .join(' ');
  const cliCommand = `monomind doc remove ${shellArg(input.path)} ${flags}`;
  if (!canElicit(ctx)) {
    return {
      status: 'fallback',
      cliCommand,
      message: `Destructive knowledge_remove --purge requires confirmation, which this MCP client does not support (no capabilities.elicitation). Run in your terminal: ${cliCommand}`,
    };
  }
  const targetDesc = input.global
    ? `global brain document "${input.path}"`
    : `document "${input.path}" (scope: ${input.scope || 'shared'})`;
  const res = await requestFormElicitation(ctx, {
    message: `Permanently remove and compact (purge) ${targetDesc}? This cannot be undone.`,
    requestedSchema: {
      type: 'object',
      properties: {
        confirm: {
          type: 'boolean',
          title: 'Confirm permanent purge',
          description: 'Set to true to permanently purge and compact the store',
          default: false,
        },
      },
      required: ['confirm'],
    },
  });
  if (res.action === 'accept' && res.content?.confirm === true) {
    return { status: 'confirmed' };
  }
  return { status: res.action === 'decline' ? 'declined' : 'cancelled' };
}

/**
 * Confirmation gate shared by MCP transports for `knowledge_remove` with
 * `purge: true` (excluding `global: true`, which the tool refuses itself).
 * Returns an MCP tool result when the call must stop (fallback or declined),
 * or `null` when the tool may proceed.
 */
export async function gateKnowledgeRemovePurge(
  toolName: string,
  toolParams: Record<string, unknown>,
  ctx: ElicitationSessionContext = { sessionId: 'no-elicitation' },
): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
} | null> {
  if (toolName !== 'knowledge_remove' || toolParams.purge !== true || toolParams.global === true) {
    return null;
  }
  const pathArg = typeof toolParams.path === 'string' ? toolParams.path : '';
  const scopeArg = typeof toolParams.scope === 'string' ? toolParams.scope : undefined;
  const confirmation = await elicitKnowledgeRemovePurge(ctx, {
    path: pathArg,
    scope: scopeArg,
  });
  if (confirmation.status === 'fallback') {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: false,
            requiresConfirmation: true,
            fallback: confirmation.cliCommand,
            message: confirmation.message,
          }),
        },
      ],
      isError: true,
    };
  }
  if (confirmation.status !== 'confirmed') {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: false,
            cancelled: true,
            reason: `knowledge_remove --purge ${confirmation.status} by user`,
          }),
        },
      ],
      isError: false,
    };
  }
  return null;
}

export type OrgSetDiffApprovalResult =
  | { status: 'approved'; note?: string }
  | { status: 'declined' | 'cancelled' }
  | { status: 'fallback'; cliCommand: string; message: string };

export async function elicitOrgSetDiffApproval(
  ctx: ElicitationSessionContext,
  input: { org: string; diffLines: string[]; expectHash?: string },
): Promise<OrgSetDiffApprovalResult> {
  const cliCommand = `monomind org sign ${input.org}${input.expectHash ? ` --expect-hash ${input.expectHash}` : ''}`;
  if (!canElicit(ctx)) {
    return {
      status: 'fallback',
      cliCommand,
      message: `Client does not advertise capabilities.elicitation. Review and approve the signed org diff via CLI: ${cliCommand}`,
    };
  }
  const hidden = input.diffLines.length - 20;
  const diffPreview =
    (input.diffLines.slice(0, 20).join('\n') || '(no diff lines)') +
    (hidden > 0 ? `\n… ${hidden} more line(s) not shown` : '');
  const res = await requestFormElicitation(ctx, {
    message: `Approve and sign org "${input.org}" config diff?\n${diffPreview}`,
    requestedSchema: {
      type: 'object',
      properties: {
        approve: {
          type: 'boolean',
          title: 'Approve and sign diff',
          description: 'Set to true to approve and sign these org config changes',
          default: false,
        },
        note: {
          type: 'string',
          title: 'Operator note (optional)',
        },
      },
      required: ['approve'],
    },
  });
  if (res.action === 'accept' && res.content?.approve === true) {
    const note =
      typeof res.content.note === 'string' && res.content.note.trim()
        ? res.content.note.trim()
        : undefined;
    return { status: 'approved', ...(note ? { note } : {}) };
  }
  return { status: res.action === 'decline' ? 'declined' : 'cancelled' };
}
