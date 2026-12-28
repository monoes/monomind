// packages/@monomind/cli/src/orgrt/acp-runner.ts
/**
 * AcpAgentRunner — generic AgentRunner speaking the Agent Client Protocol
 * (https://agentclientprotocol.com) over JSON-RPC 2.0 stdio.
 *
 * Configured via `runtime: "acp"` and `adapter_config.command` (an argv array
 * or command string) so any ACP-compliant agent CLI can be plugged into org
 * roles or `agent exec` without a Monomind release.
 *
 * Wire lifecycle:
 *   initialize -> session/new (or session/load when resuming, dropping replay
 *   notifications until load completes) -> session/prompt per mailbox message
 *   (plus org fence-tool follow-up rounds when args.tools is non-empty).
 */

import { AcpBusBridge } from './acp-bus.js';
import { evaluateAcpPermission } from './acp-permission.js';
import {
  AcpToolTracker,
  addAcpUsage,
  hasAcpTokenUsage,
  mapAcpStopReason,
  parseAcpUsage,
  resolveAcpCommand,
  resolveAcpModelConfigId,
} from './acp-protocol.js';
import { defaultSpawnAcpProcess, openAcpConnection } from './acp-session.js';
import type {
  AcpRunArgs,
  AcpRunnerOptions,
  AcpToolCallPayload,
  SpawnAcpProcess,
} from './acp-types.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from './agent-runner.js';
import { computeSafeChunk } from './antigravity-runner.js';
import {
  buildToolProtocol,
  formatToolResults,
  parseToolCalls,
  runToolRound,
  TOOL_CALL_RE,
} from './tool-fence.js';

export { defaultSpawnAcpProcess } from './acp-session.js';
export type {
  AcpProcess,
  AcpRunArgs,
  AcpRunnerOptions,
  SpawnAcpProcess,
} from './acp-types.js';

const CLIENT_INFO = { name: 'monomind', version: '1.0.0' };

function extractPromptText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  const r = raw as { message?: { content?: unknown }; text?: unknown } | null | undefined;
  if (typeof r?.text === 'string') return r.text;
  const content = r?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        typeof b === 'string'
          ? b
          : b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string'
            ? ((b as { text: string }).text as string)
            : '',
      )
      .filter(Boolean)
      .join('\n');
  }
  return String(raw ?? '');
}

function emitToolActivity(bus: AcpBusBridge, msg: AgentMessage, sessionId: string): void {
  if (msg.type === 'tool_use' && msg.tool_use_id) {
    bus.toolStart({
      id: msg.tool_use_id,
      tool: msg.tool ?? 'unknown_tool',
      kind: msg.kind,
      input: msg.input,
      sessionId,
    });
  } else if (msg.type === 'tool_result' && msg.tool_use_id) {
    bus.toolEnd({
      id: msg.tool_use_id,
      tool: msg.tool ?? 'unknown_tool',
      isError: msg.is_error === true,
      denied: msg.denied,
      durationMs: msg.duration_ms,
      sessionId,
    });
  }
}

export class AcpAgentRunner implements AgentRunner {
  private readonly opts: AcpRunnerOptions;
  private readonly spawnFn: SpawnAcpProcess;

  constructor(opts: AcpRunnerOptions = {}) {
    this.opts = opts;
    this.spawnFn = opts.spawnFn ?? defaultSpawnAcpProcess;
  }

  async *run(rawArgs: AgentRunArgs): AsyncIterable<AgentMessage> {
    const args = rawArgs as AcpRunArgs;
    const { bin, argv } = resolveAcpCommand(this.opts.command, args);
    const streamPartials = args.extras?.includePartialMessages === true;
    const roleId = args.acpRoleId ?? this.opts.roleId ?? args.env.MONOMIND_ORG_ROLE ?? 'acp';
    const rawBus = args.acpBus ?? this.opts.bus;
    const bus = new AcpBusBridge(rawBus, roleId);
    // Asked for tool events: the org's ToolActivityTracker emits tool_activity.
    const bridgeTools = args.extras?.includeToolUseEvents !== true;
    // Scoped org roles record tool decisions in PolicyEngine via canUseTool.
    const bridgeApprovals = args.access === 'full' || !args.canUseTool;

    const conn = openAcpConnection({
      bin,
      argv,
      args,
      opts: this.opts,
      spawnFn: this.spawnFn,
      bus,
    });
    const toolTracker = new AcpToolTracker();
    const deniedToolIds = new Set<string>();
    const hasFenceTools = args.tools.length > 0;

    try {
      // 1. ACP initialize handshake
      const initId = conn.sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: CLIENT_INFO,
      });
      const initResp = await conn.waitForResponse(initId, 'initialize');
      const agentCaps = (initResp.result?.agentCapabilities ?? {}) as Record<string, unknown>;
      const agentInfo = (initResp.result?.agentInfo ?? {}) as Record<string, unknown>;
      bus.session('initialized', {
        protocolVersion: initResp.result?.protocolVersion ?? 1,
        agentInfo,
        capabilities: agentCaps,
      });

      // 2. Open or resume ACP session
      let sessionId: string;
      let resumed = false;
      let sessionResult: Record<string, unknown> | undefined;
      if (args.resume && agentCaps.loadSession === true) {
        const loadId = conn.sendRequest('session/load', {
          sessionId: args.resume,
          cwd: args.cwd,
          mcpServers: [],
        });
        const loadResp = await conn.waitForResponse(loadId, `session/load(${args.resume})`);
        sessionResult = loadResp.result;
        sessionId = args.resume;
        resumed = true;
        bus.session('loaded', { sessionId });
      } else {
        const newId = conn.sendRequest('session/new', { cwd: args.cwd, mcpServers: [] });
        const newResp = await conn.waitForResponse(newId, 'session/new');
        sessionResult = newResp.result;
        const createdId = newResp.result?.sessionId;
        if (typeof createdId !== 'string' || !createdId) {
          throw new Error('AcpAgentRunner: session/new did not return a sessionId');
        }
        sessionId = createdId;
        bus.session('created', { sessionId });
      }
      conn.setSessionId(sessionId);

      // 2b. Apply requested model via ACP session/set_config_option (or emit a
      //     status notice if the agent does not support model selection).
      if (args.model) {
        const modelConfigId = resolveAcpModelConfigId(sessionResult);
        const emitUnsupported = (detail: string) => {
          rawBus?.emit({
            type: 'status',
            from: roleId,
            reason: 'acp-model-unsupported',
            msg: `ACP agent does not support selecting model "${args.model}": ${detail}`,
            data: { sessionId, model: args.model, detail },
          });
        };
        if (modelConfigId === null) {
          emitUnsupported('no model entry in session configOptions');
        } else {
          const setId = conn.sendRequest('session/set_config_option', {
            sessionId,
            configId: modelConfigId,
            value: args.model,
          });
          try {
            await conn.waitForResponse(setId, 'session/set_config_option');
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.startsWith('AcpAgentRunner: session/set_config_option failed:')) {
              emitUnsupported(msg);
            } else {
              throw err;
            }
          }
        }
      }
      conn.markReady();

      // 3. Drive each mailbox prompt turn
      let isFirstPrompt = !resumed;
      // cost_usd is the run's running total (cumulative-meter.ts). usage_update
      // cost is already cumulative; a prompt response's cost is that turn's.
      let sessionCost: number | undefined;
      let turnCosts: number | undefined;
      for await (const rawPrompt of args.prompt) {
        const userText = extractPromptText(rawPrompt);
        const prefix = isFirstPrompt
          ? [args.systemPrompt, buildToolProtocol(args.tools)].filter(Boolean).join('')
          : '';
        let nextMessage = prefix ? `${prefix}\n\n---\n\n${userText}` : userText;
        isFirstPrompt = false;

        const totals = {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        };
        let lastStopReason: unknown = 'end_turn';
        let round = 0;
        let modelSteps = 0;
        let maxTurnsHit = false;

        conn.setTurnInFlight(true);
        try {
          for (;;) {
            const promptReqId = conn.sendRequest('session/prompt', {
              sessionId,
              prompt: [{ type: 'text', text: nextMessage }],
            });
            bus.turn('start', { sessionId, round });

            const roundTexts: string[] = [];
            let pendingText = '';
            let streamedChars = 0;
            let phase: 'idle' | 'model' | 'tools' = 'idle';
            const roundUpdateUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
            let hasRoundUpdateTokens = false;

            const countStep = () => {
              if (phase === 'model') return;
              phase = 'model';
              modelSteps++;
              if (args.maxTurns > 0 && modelSteps > args.maxTurns && !maxTurnsHit) {
                maxTurnsHit = true;
                conn.send({ method: 'session/cancel', params: { sessionId } });
                bus.session('cancelled', {
                  sessionId,
                  reason: 'max_turns',
                  maxTurns: args.maxTurns,
                });
              }
            };

            const flushProse = (): AgentMessage[] => {
              if (!pendingText) return [];
              const raw = pendingText;
              roundTexts.push(raw);
              pendingText = '';
              if (streamPartials) {
                const visible = hasFenceTools ? raw.replace(TOOL_CALL_RE, '') : raw;
                const tail = visible.slice(streamedChars);
                streamedChars = 0;
                return tail ? [{ type: 'assistant', session_id: sessionId, text: tail }] : [];
              }
              streamedChars = 0;
              const visible = hasFenceTools ? raw.replace(TOOL_CALL_RE, '').trim() : raw;
              return visible.trim()
                ? [{ type: 'assistant', session_id: sessionId, text: visible }]
                : [];
            };

            const flushOpenTools = (reason: string): AgentMessage[] => {
              const msgs = toolTracker.flush(sessionId, reason);
              if (bridgeTools) for (const msg of msgs) emitToolActivity(bus, msg, sessionId);
              return msgs;
            };

            let promptDone = false;
            while (!promptDone) {
              const ev = await conn.nextEvent();
              if (ev.kind !== 'rpc') {
                yield* flushOpenTools(ev.kind === 'aborted' ? 'cancelled' : ev.kind);
                throw conn.fatalError(ev);
              }
              const m = ev.msg;

              // Server -> Client request
              if (m.method !== undefined && m.id !== undefined) {
                if (m.method === 'session/request_permission') {
                  let tc = m.params?.toolCall as Partial<AcpToolCallPayload> | undefined;
                  if (typeof tc?.toolCallId === 'string') {
                    tc = toolTracker.merge({ ...tc, toolCallId: tc.toolCallId });
                    if (!toolTracker.hasOpen(tc.toolCallId as string)) {
                      countStep();
                      for (const msg of flushProse()) yield msg;
                      const startMsg = toolTracker.start(tc as AcpToolCallPayload, sessionId);
                      if (startMsg) {
                        if (bridgeTools) emitToolActivity(bus, startMsg, sessionId);
                        yield startMsg;
                      }
                    }
                  }
                  if (maxTurnsHit) {
                    // ACP: after session/cancel, pending requests get 'cancelled'.
                    conn.send({ id: m.id, result: { outcome: { outcome: 'cancelled' } } });
                    continue;
                  }
                  // A policy decision may wait on a human: that is not agent silence.
                  conn.setFenceToolInFlight(true);
                  const decision = await evaluateAcpPermission(
                    { ...m.params, toolCall: tc },
                    args,
                  ).finally(() => conn.setFenceToolInFlight(false));
                  if (!decision.allowed && decision.toolCallId) {
                    deniedToolIds.add(decision.toolCallId);
                  }
                  if (bridgeApprovals || decision.overridden) {
                    bus.approval({
                      tool: decision.toolName,
                      allowed: decision.allowed,
                      callId: decision.toolCallId,
                      optionId: decision.optionId,
                      optionKind: decision.optionKind,
                      reason: decision.reason,
                    });
                  }
                  conn.send({ id: m.id, result: { outcome: decision.outcome } });
                } else {
                  conn.send({
                    id: m.id,
                    error: { code: -32601, message: `Method not supported: ${m.method}` },
                  });
                }
                continue;
              }

              // session/update notification
              if (m.method === 'session/update') {
                const u = (m.params?.update ?? {}) as Record<string, unknown>;
                const kind = u.sessionUpdate;
                if (kind === 'agent_message_chunk') {
                  const text = (u.content as { text?: unknown } | undefined)?.text;
                  if (typeof text === 'string' && text) {
                    countStep();
                    pendingText += text;
                    if (streamPartials) {
                      const safe = hasFenceTools
                        ? computeSafeChunk(pendingText, 0).chunk
                        : pendingText;
                      if (safe.length > streamedChars) {
                        const delta = safe.slice(streamedChars);
                        streamedChars = safe.length;
                        yield { type: 'assistant', session_id: sessionId, text: delta };
                      }
                    }
                  }
                } else if (kind === 'agent_thought_chunk') {
                  countStep();
                } else if (
                  (kind === 'tool_call' || kind === 'tool_call_update') &&
                  typeof u.toolCallId === 'string'
                ) {
                  const tc = toolTracker.merge(u as unknown as AcpToolCallPayload);
                  const done = ['completed', 'failed', 'cancelled'].includes(tc.status ?? '');
                  conn.sampleNow();
                  const msgs: AgentMessage[] = [];
                  if (done) {
                    // end() also synthesizes the start of a call never announced.
                    const denied = deniedToolIds.has(tc.toolCallId);
                    msgs.push(...toolTracker.end(tc, sessionId, denied));
                  } else {
                    const startMsg = toolTracker.start(tc, sessionId);
                    if (startMsg) msgs.push(startMsg);
                  }
                  // A progress-only update yields nothing and must not split the prose.
                  if (msgs.length > 0) {
                    if (msgs.some((msg) => msg.type === 'tool_use')) countStep();
                    if (done) phase = 'tools';
                    for (const msg of flushProse()) yield msg;
                  }
                  for (const msg of msgs) {
                    if (bridgeTools) emitToolActivity(bus, msg, sessionId);
                    yield msg;
                  }
                } else if (kind === 'usage_update') {
                  const usage = parseAcpUsage(u);
                  if (hasAcpTokenUsage(usage)) {
                    addAcpUsage(roundUpdateUsage, usage);
                    hasRoundUpdateTokens = true;
                  }
                  sessionCost = usage?.cost_usd ?? sessionCost;
                } else if (kind === 'plan') {
                  bus.update('plan', { sessionId, entries: u.entries });
                } else if (kind === 'current_mode_update') {
                  bus.update('mode', { sessionId, modeId: u.currentModeId });
                } else if (kind === 'state_update') {
                  bus.update('state', { sessionId, state: u.state });
                }
                continue;
              }

              // Response to our session/prompt request
              if (m.id === promptReqId && m.method === undefined) {
                yield* flushProse();
                yield* flushOpenTools(
                  maxTurnsHit || m.result?.stopReason === 'cancelled' ? 'cancelled' : 'incomplete',
                );
                if (m.error) {
                  throw new Error(
                    `AcpAgentRunner: session/prompt failed: ${m.error.message ?? JSON.stringify(m.error)}`,
                  );
                }
                lastStopReason = maxTurnsHit ? 'max_turn_requests' : m.result?.stopReason;
                const usage = parseAcpUsage(m.result?.usage ?? m.result);
                if (hasAcpTokenUsage(usage)) {
                  addAcpUsage(totals, usage);
                } else if (hasRoundUpdateTokens) {
                  totals.input += roundUpdateUsage.input;
                  totals.output += roundUpdateUsage.output;
                  totals.cacheRead += roundUpdateUsage.cacheRead;
                  totals.cacheWrite += roundUpdateUsage.cacheWrite;
                }
                if (usage?.cost_usd !== undefined) turnCosts = (turnCosts ?? 0) + usage.cost_usd;
                bus.turn('end', {
                  sessionId,
                  round,
                  stopReason: typeof lastStopReason === 'string' ? lastStopReason : 'end_turn',
                });
                promptDone = true;
              }
            }

            // Fence-protocol org tool loop (when org tools are registered)
            if (!hasFenceTools || maxTurnsHit) break;
            const malformedNotes: string[] = [];
            const calls = parseToolCalls(roundTexts, (_raw, err) => malformedNotes.push(err));
            for (const note of malformedNotes) {
              yield {
                type: 'assistant',
                session_id: sessionId,
                text: `[monomind] malformed tool_call fence: ${note}`,
              };
            }
            if (calls.length === 0) break;
            round++;
            conn.setFenceToolInFlight(true);
            const outcome = await runToolRound(args, calls, round).finally(() =>
              conn.setFenceToolInFlight(false),
            );
            if (outcome.note) {
              yield { type: 'assistant', session_id: sessionId, text: outcome.note };
            }
            if (!outcome.results) break;
            nextMessage = formatToolResults(calls, outcome.results);
          }
        } finally {
          conn.setTurnInFlight(false);
        }

        const { subtype, isError } = mapAcpStopReason(lastStopReason);
        const cost = sessionCost ?? turnCosts;
        yield {
          type: 'result',
          session_id: sessionId,
          subtype,
          is_error: isError,
          input_tokens: totals.input,
          output_tokens: totals.output,
          ...(totals.cacheRead > 0 ? { cache_read_input_tokens: totals.cacheRead } : {}),
          ...(totals.cacheWrite > 0 ? { cache_creation_input_tokens: totals.cacheWrite } : {}),
          ...(cost !== undefined ? { cost_usd: cost } : {}),
        };
      }
    } finally {
      conn.dispose();
    }
  }
}
