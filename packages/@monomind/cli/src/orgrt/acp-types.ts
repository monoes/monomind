// packages/@monomind/cli/src/orgrt/acp-types.ts
/**
 * Types for the generic Agent Client Protocol (ACP) runner over JSON-RPC 2.0
 * stdio (https://agentclientprotocol.com).
 */

import type { AgentRunArgs } from './agent-runner-types.js';
import type { OrgBus } from './bus.js';

export type JsonRpcId = number | string;

export interface JsonRpcError {
  code?: number;
  message?: string;
  data?: unknown;
}

export interface JsonRpcMessage {
  jsonrpc?: '2.0';
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: JsonRpcError;
}

export interface AcpToolCallPayload {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: unknown;
  parentToolCallId?: string | null;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpPermissionRequest {
  sessionId?: string;
  toolCall?: Partial<AcpToolCallPayload>;
  options?: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };

export interface AcpUsageDelta {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cost_usd?: number;
}

/** Extended AgentRunArgs fields consumed by AcpAgentRunner. */
export interface AcpRunArgs extends AgentRunArgs {
  /** Role/org `adapter_config.command`: argv array or command string. */
  acpCommand?: string | string[];
  /** Optional OrgBus to receive ACP session, turn, tool, and approval events. */
  acpBus?: OrgBus;
  /** Role id attributed on OrgBus events (defaults to env.MONOMIND_ORG_ROLE). */
  acpRoleId?: string;
}

export interface AcpProcessStdin {
  destroyed?: boolean;
  writable?: boolean;
  write(data: string): unknown;
  end(): unknown;
  on?(event: string, cb: (err: Error) => void): unknown;
}

export interface AcpProcess {
  stdin: AcpProcessStdin;
  stdout: { on(event: 'data', cb: (chunk: Buffer) => void): unknown };
  stderr?: { on(event: 'data', cb: (chunk: Buffer) => void): unknown };
  on(event: string, cb: (...args: unknown[]) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
  /** Stop descendant tracking (no-op for fake/in-process transports). */
  stop?: () => void;
  /** Sample descendant tree on tool boundaries when supported. */
  sampleNow?: () => void;
}

export type SpawnAcpProcess = (
  command: string,
  argv: string[],
  options: { cwd: string; env: Record<string, string | undefined> },
  args: Pick<AgentRunArgs, 'access' | 'onProcessSpawned'>,
) => AcpProcess;

export interface AcpRunnerOptions {
  /** Default command (argv array or string) when args.acpCommand is unset. */
  command?: string | string[];
  /** Process spawner seam for testing against an in-process fake ACP agent. */
  spawnFn?: SpawnAcpProcess;
  /** Default OrgBus when args.acpBus is unset. */
  bus?: OrgBus;
  /** Default role id for OrgBus attribution. */
  roleId?: string;
  /** Max silence during initialize/session setup before killing (ms). */
  startupTimeoutMs?: number;
  /** Short ceiling for optional session/set_config_option model selection (ms). */
  modelSelectTimeoutMs?: number;
  /** Max silence while a prompt turn is in flight before killing (ms). */
  turnSilenceTimeoutMs?: number;
  /** Grace window between SIGTERM and SIGKILL on teardown (ms). */
  exitGraceMs?: number;
}
