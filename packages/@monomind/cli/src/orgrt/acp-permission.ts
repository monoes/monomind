// packages/@monomind/cli/src/orgrt/acp-permission.ts
/** Decides ACP `session/request_permission` requests via `access` / `canUseTool`. */

import { acpToolLabel, asRecord } from './acp-protocol.js';
import type {
  AcpPermissionOption,
  AcpPermissionOutcome,
  AcpPermissionRequest,
  AcpToolCallPayload,
} from './acp-types.js';
import type { AgentRunArgs } from './agent-runner-types.js';
import { canonicalTool } from './kimicode-runner-tools.js';

/** Policy tool name per ACP kind: the title is agent-written free text. */
const KIND_POLICY_TOOL: Record<string, string> = {
  execute: 'Bash',
  read: 'Read',
  edit: 'Edit',
  delete: 'Edit',
  move: 'Edit',
  search: 'Grep',
  fetch: 'WebFetch',
};

/** The tool name and input the policy engine judges, in the keys it checks. */
function policyCall(tc: Partial<AcpToolCallPayload> | undefined): {
  toolName: string;
  input: Record<string, unknown>;
} {
  const kind = typeof tc?.kind === 'string' ? tc.kind : '';
  const toolName = Object.hasOwn(KIND_POLICY_TOOL, kind)
    ? KIND_POLICY_TOOL[kind]
    : acpToolLabel(tc);
  const raw = asRecord(tc?.rawInput);
  const { files, ...canonical } = canonicalTool(toolName, raw).input;
  const input: Record<string, unknown> = { ...raw, ...canonical };
  // An edit without old/new strings canonicalizes to a `files` list.
  input.file_path ??= (files as Array<{ file_path?: string }> | undefined)?.[0]?.file_path;
  if (input.file_path === undefined) delete input.file_path;
  if (toolName === 'Bash' && typeof input.command !== 'string') input.command = tc?.title ?? '';
  const paths = (Array.isArray(tc?.locations) ? tc.locations : [])
    .map((l) => asRecord(l).path)
    .filter((p): p is string => typeof p === 'string');
  if (paths.length > 0) {
    input.file_path ??= paths[0];
    input.edits ??= paths.map((file_path) => ({ file_path }));
  }
  return { toolName, input };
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
  /** Allowed by access/policy, but refused here: no usable option was offered. */
  overridden?: boolean;
}

/** Decide an ACP `session/request_permission` request via `access` / `canUseTool`. */
export async function evaluateAcpPermission(
  params: AcpPermissionRequest | Record<string, unknown> | undefined,
  args: Pick<AgentRunArgs, 'access' | 'canUseTool'>,
): Promise<EvaluatedAcpPermission> {
  const req = (params ?? {}) as AcpPermissionRequest;
  const options = Array.isArray(req.options) ? req.options : [];
  const tc = req.toolCall;
  const { toolName, input } = policyCall(tc);
  const toolCallId = typeof tc?.toolCallId === 'string' ? tc.toolCallId : undefined;

  let allowed = false;
  let reason: string | undefined;
  let preferAlways = false;

  if (args.access === 'full') {
    allowed = true;
    preferAlways = true;
  } else if (args.canUseTool) {
    const decision = await args.canUseTool(toolName, input, { toolUseId: toolCallId });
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
      : // never allow_always: the agent would stop asking the policy
        pickOption(options, 'allow_once')
    : pickOption(options, 'reject_once', 'reject_always');

  const finalAllowed = allowed && chosen !== undefined;
  const overridden = allowed && !finalAllowed;
  if (overridden) reason = 'the ACP agent offered no usable allow option';
  return {
    allowed: finalAllowed,
    outcome: chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' },
    toolName,
    toolCallId,
    optionId: chosen?.optionId,
    optionKind: chosen?.kind,
    ...(reason ? { reason } : {}),
    ...(overridden ? { overridden } : {}),
  };
}
