// packages/@monomind/cli/src/orgrt/opencode-runner.ts
/**
 * OpencodeAgentRunner — AgentRunner impl backed by the opencode server.
 *
 * Architectural difference from ClaudeAgentRunner:
 *   - Claude's `query()` runs the whole agent loop IN-PROCESS (tools execute
 *     inside the same Node process as the daemon). That's why ClaudeAgentRunner
 *     can register org tools (org_send, ask_human, …) directly via
 *     createSdkMcpServer.
 *   - opencode runs the agent loop in its OWN server process. The SDK is a
 *     remote client: create a session, kick off a prompt, watch a shared
 *     event stream for what happens.
 *
 * Streaming — LIVE-VERIFIED against a real opencode server (v1.18.30,
 * @opencode-ai/sdk 1.18.15), not just the installed .d.ts, which turned out
 * to be incomplete for this specific need:
 *   - `client.session.promptAsync({ path, body })` is fire-and-forget —
 *     `POST /session/{id}/prompt_async` returns 204 with no body. Unlike the
 *     blocking `session.prompt()` this runner used before, there is no
 *     response to read text or usage from; everything comes from the event
 *     stream below.
 *   - `client.event.subscribe()` resolves `{ stream: AsyncGenerator<Event> }`
 *     (SSE). The two events this runner needs:
 *       `message.part.delta` — `{sessionID, messageID, partID, field, delta}`
 *         — the REAL per-token/per-chunk text event. This is NOT in the
 *         installed SDK's own `Event` union type at all (only
 *         `message.part.updated` is, whose own `delta?: string` field was
 *         observed to always be `undefined` live — the .d.ts is stale
 *         relative to the server's actual wire format). Confirmed live: a
 *         real generation emits dozens of these per part.
 *       `message.updated` — `{info: AssistantMessage}` — fires repeatedly as
 *         a message evolves; `info.time.completed` being set (confirmed live
 *         on both a normal completion and a provider error) is the reliable
 *         "this assistant message is fully done" signal, at which point
 *         `info.tokens`/`info.cost` are the final values for the round.
 *     `message.part.updated`'s own full `part.text` snapshot (fired once
 *     when a part is created, empty, and again as it's completed) is kept as
 *     a checkpoint but the incremental visible stream is driven by
 *     `message.part.delta` — same decouple-and-diff shape as
 *     antigravity-runner.ts/qwen-rpc-runner.ts: `computeSafeChunk` picks out
 *     what's fence-safe to reveal from the accumulating per-part raw text,
 *     diffed against how much of that part has already been shown; the
 *     final reconciliation at round end reveals anything the incremental
 *     path hasn't (normally nothing).
 *   - A message's `reasoning`-type parts also emit `message.part.delta`
 *     events with `field:"text"` — excluded from visible output the same
 *     way Claude's thinking blocks are, by checking the owning part's own
 *     `type` (tracked from `message.part.updated`, which always precedes
 *     that part's first delta).
 *   - Because prompt() no longer blocks, the previous undici headers-timeout
 *     workaround is less critical for the prompt call itself (which now
 *     returns near-instantly), but the SSE connection is still a long-lived
 *     body stream for the whole role's lifetime — the same generous
 *     dispatcher (headersTimeout + bodyTimeout:0) is kept for it.
 *
 * Org tools (org_send, knowledge_search, …) travel over the shared FENCE
 * PROTOCOL (tool-fence.ts): rendered into the system prompt, parsed out of
 * the assistant text, executed in-process, results fed back into the same
 * session — same mechanism as KimiCodeAgentRunner. `parseToolCalls` needs
 * each text part's RAW (fence-intact) text, so that — not the fence-stripped
 * visible text — is what's collected per part for it, exactly as the
 * previous blocking-call implementation did.
 *
 * Coder mode (plan MM3, contract §4/§5):
 *   - opencode's agent loop writes one assistant message PER STEP (a step
 *     that calls a native tool completes with `finish: "tool-calls"` and
 *     the next step is a new message), so a round collects every assistant
 *     message in the session and ends on the first one that completes with
 *     any other finish — or on `session.idle` once everything seen is done.
 *   - `type:"tool"` parts become matched tool_use/tool_result messages
 *     (opencode-runner-tools.ts), gated like the Claude runner's.
 *   - Full access: permission override + `always` replies + process-group
 *     spawn (opencode-runner-server.ts). Effort → the model's variant.
 *   - settingSources: nothing to un-isolate — the served instance always
 *     loads the user's opencode config and the project's opencode.json,
 *     AGENTS.md and MCP servers; full mode overrides only `permission`.
 *
 * Non-disturbance guarantees:
 *   - The SDK is installed and imported on first use (utils/optional-deps.ts);
 *     the package does not depend on @opencode-ai/sdk. Selected only via MONOMIND_RUNTIME=opencode; without
 *     it the Claude path is byte-for-byte unchanged and run() rejects with a
 *     clear actionable error instead of crashing at import time.
 */

import { ensureOptionalDependency } from '../utils/optional-deps.js';
import {
  type AgentMessage,
  type AgentRunArgs,
  type AgentRunner,
  killOnAbort,
} from './agent-runner.js';
import { computeSafeChunk } from './antigravity-runner.js';
// Reused, not reimplemented — see antigravity-runner.ts's own header for why
// a fence can legitimately span multiple incremental deltas and must never
// surface, complete or partial, in visible text.
import { hostSleep } from './host-suspend.js';
import {
  createOpencodeFetch,
  type OpencodeServer,
  openEventStream,
  RESTRICTED_NEEDS_OWN_SERVER,
  replyPermission,
  resolveEffortVariant,
  startOpencodeServer,
  withTimeout,
} from './opencode-runner-server.js';
import { OpencodeToolParts } from './opencode-runner-tools.js';
import { opencodeImageParts } from './runner-image-input.js';
import {
  buildToolProtocol,
  formatToolResults,
  parseToolCalls,
  runToolRound,
  TOOL_CALL_RE,
} from './tool-fence.js';

/** How long a single tool round may take — from sending the prompt to its
 *  assistant message completing — before we give up (2 hours — org turns
 *  with tool loops are long). Also drives the undici dispatcher's headers
 *  timeout for the long-lived event-stream connection. */
const TURN_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export class OpencodeAgentRunner implements AgentRunner {
  constructor(private opencodeUrl?: string) {}

  async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
    // Incremental streaming is opt-in via extras, not unconditional — same
    // reasoning as every other subprocess runner this session
    // (ClaudeAgentRunner/AntigravityAgentRunner/QwenRpcAgentRunner):
    // session.ts (the org runtime) wants exactly one AgentMessage per text
    // part for its chat-bus/state-detector, regardless of which runner
    // backs the role; agent-exec.ts sets this for every runtime, session.ts
    // never does.
    const streamPartials = args.extras?.includePartialMessages === true;

    // Installed on first use, not a dependency: the SDK pins a vulnerable
    // cross-spawn that only our own lockfile can replace (#954).
    const sdk = await ensureOptionalDependency<any>('@opencode-ai/sdk');

    // Connect: either attach to a running server (opencodeUrl / OPENCODE_URL)
    // or spawn an ephemeral one. Spawning per role keeps org roles isolated
    // from the user's interactive opencode state — and is the only path that
    // can carry the role's session env (#262, see startOpencodeServer).
    const full = args.access === 'full';
    const restricted = args.sandbox === 'restricted'; // #482: every ask is rejected
    let client: any;
    let server: OpencodeServer | null = null;
    const attachUrl = this.opencodeUrl || process.env.OPENCODE_URL;
    if (attachUrl && restricted) throw new Error(RESTRICTED_NEEDS_OWN_SERVER);
    const scopedFetch = await createOpencodeFetch(TURN_TIMEOUT_MS);
    const fetchOpt = scopedFetch.fetch ? { fetch: scopedFetch.fetch } : {};
    if (attachUrl) {
      client = sdk.createOpencodeClient({ baseUrl: attachUrl, directory: args.cwd, ...fetchOpt });
    } else {
      try {
        server = await startOpencodeServer(args);
      } catch (err) {
        scopedFetch.close();
        throw err;
      }
      client = sdk.createOpencodeClient({ baseUrl: server.url, ...fetchOpt });
    }
    const baseUrl = attachUrl ?? server!.url;

    // Abort hook (see AgentRunArgs.signal): the only child this runner owns
    // is the ephemeral server it spawned — kill it (in full mode its whole
    // process tree, process-group-spawn.ts) so its process dies,
    // which also tears down the event-stream connection below and fails the
    // in-flight round instead of running on unobserved. (Attached servers
    // are the user's — never close those.)
    const unsubscribeAbort = killOnAbort(args.signal, {
      kill: (signal) => {
        try {
          server?.target.kill(signal);
        } catch {
          /* best-effort */
        }
      },
    });

    // Kept up between the awaits too, so no sleep during a round goes unseen.
    const releaseClock = hostSleep.retain();
    try {
      // ONE subscription for this role's whole lifetime — every round below
      // pulls from the SAME iterator so no event landing between two rounds is
      // ever missed. Opened before any prompt is sent: the SDK connects only
      // on the first read (openEventStream).
      const eventsSub: any = await client.event.subscribe();
      const events = await openEventStream(eventsSub.stream);
      // One opencode session per role run. The system prompt (plus the fence
      // protocol for org tools) is carried on each prompt() call's `system`
      // field — opencode has no per-session system-prompt binding.
      const systemPrompt = args.systemPrompt + buildToolProtocol(args.tools);
      let sessionId: string | undefined = args.resume;
      if (sessionId) {
        // opencode's session.create has no resume/id parameter (only
        // parentID/title) — resuming means reusing the existing session id
        // directly. session.get confirms the session still exists on the
        // opencode server before we drive prompt() calls against it.
        // The client reports a missing session as `{error}`, not a throw.
        const got = await client.session.get({ path: { id: sessionId } });
        if (got?.error) {
          throw new Error(
            `OpencodeAgentRunner: cannot resume opencode session ${sessionId}: ` +
              (got.error?.data?.message ?? got.error?.name ?? JSON.stringify(got.error)),
          );
        }
      } else {
        const created = await client.session.create({ body: { title: 'monomind-org-role' } });
        sessionId = created?.data?.id ?? created?.id;
      }
      if (!sessionId) {
        throw new Error(
          'OpencodeAgentRunner: session.create returned no id — check the opencode server is healthy.',
        );
      }

      // Model: AgentRunArgs.model is "provider/model" (e.g.
      // "anthropic/claude-sonnet-4"); the SDK wants the two halves separate.
      const modelParts = typeof args.model === 'string' ? args.model.split('/') : [];
      const model =
        modelParts.length >= 2
          ? { providerID: modelParts[0], modelID: modelParts.slice(1).join('/') }
          : undefined;
      const variant = await resolveEffortVariant(client, args.model, args.effort);
      // Attached pictures go with the first prompt only, when the turn's model
      // takes images (otherwise the file path already in the prompt is used).
      let imageParts = args.images?.length
        ? await opencodeImageParts(client, {
            model: args.model,
            resumedSessionId: args.resume ? sessionId : undefined,
            paths: args.images,
          })
        : [];

      // Native tool calls → tool_use/tool_result, gated exactly like the
      // Claude runner's rich tool_use (#357/#365): session.ts never sets
      // either flag, so the org runtime's message stream is unchanged.
      const emitToolUse = streamPartials || args.extras?.includeToolUseEvents === true;
      const toolParts = emitToolUse ? new OpencodeToolParts(sessionId) : undefined;
      if (toolParts) {
        try {
          const st = await client.mcp?.status?.();
          toolParts.mcpServers = Object.keys(st?.data ?? {});
        } catch {
          /* MCP tools then map to kind "other" */
        }
      }
      // This role's session plus its task-subagent child sessions — whose
      // permission requests full access answers (never another client's).
      const ownSessions = new Set<string>([sessionId]);
      // Assistant messages already counted — across rounds, so a late
      // update to an earlier round's message is never re-counted.
      const completedMessages = new Set<string>();
      // This run's running sum, like every runner's cost_usd (cumulative-meter.ts).
      // undefined until a message reports a cost: a reported 0 stays 0.
      let runCost: number | undefined;

      for await (const p of args.prompt) {
        const text = typeof p === 'string' ? p : (p?.message?.content ?? String(p ?? ''));
        let nextPrompt = text;
        let turnInputTokens = 0;
        let turnOutputTokens = 0;

        // Tool-call loop: keep driving the same session until a turn produces
        // no tool_call fences (or the round cap hits).
        // runToolRound ends this loop past the round cap (#326).
        for (let round = 0; ; round++) {
          await withTimeout(
            client.session.promptAsync({
              path: { id: sessionId },
              body: {
                parts: [{ type: 'text', text: nextPrompt }, ...imageParts],
                system: systemPrompt,
                ...(model ? { model } : {}),
                ...(variant ? { variant } : {}),
              },
            }),
            TURN_TIMEOUT_MS,
            `opencode promptAsync (tool round ${round})`,
          );
          imageParts = [];

          // Per-round incremental-streaming state — reset every round, same
          // cadence as antigravity/qwen-rpc's own per-step/per-round reset.
          // The round's assistant message ids are discovered from the event
          // stream itself (promptAsync's 204 response carries no id) — one
          // per agent-loop step (see the header).
          const roundMessages = new Set<string>();
          const partTypes = new Map<string, string>();
          const partRawText = new Map<string, string>();
          const partVisible = new Map<string, string>();
          const partOrder: string[] = [];

          // The awake clock, as in withTimeout: a host sleep is not part of the turn.
          const roundDeadline = hostSleep.awake() + TURN_TIMEOUT_MS;
          for (;;) {
            const remaining = roundDeadline - hostSleep.awake();
            if (remaining <= 0) {
              throw new Error(
                `OpencodeAgentRunner: opencode round ${round} exceeded the ` +
                  `${Math.round(TURN_TIMEOUT_MS / 60000)}min turn timeout waiting for the assistant message to complete`,
              );
            }
            const next: any = await withTimeout<any>(
              events.next(),
              remaining,
              `opencode event stream (tool round ${round})`,
            );
            const ev = next?.value;
            if (next?.done || !ev) break;
            const evType = (ev as any)?.type;
            const props = (ev as any)?.properties;
            if (!props) continue;

            if (evType === 'message.updated') {
              const info = props.info;
              if (!info || info.sessionID !== sessionId || info.role !== 'assistant') continue;
              if (completedMessages.has(info.id)) continue;
              roundMessages.add(info.id);
              if (info.time?.completed) {
                completedMessages.add(info.id);
                const tokens = info.tokens ?? {};
                turnInputTokens +=
                  (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0);
                turnOutputTokens += tokens.output ?? 0;
                if (typeof info.cost === 'number') runCost = (runCost ?? 0) + info.cost;
                // A native-tool step continues in a new message; anything
                // else means this round's response is fully generated.
                if (info.finish !== 'tool-calls') break;
              }
              continue;
            }

            if (
              (evType === 'session.idle' ||
                (evType === 'session.status' && props.status?.type === 'idle')) &&
              props.sessionID === sessionId
            ) {
              // Backstop for a loop that stops after a tool step (e.g. a
              // rejected permission). A stale idle from before this round
              // is ignored: nothing has been seen yet.
              if (
                roundMessages.size > 0 &&
                [...roundMessages].every((id) => completedMessages.has(id))
              )
                break;
              continue;
            }

            if (evType === 'session.created' || evType === 'session.updated') {
              const info = props.info;
              if (info?.id && ownSessions.has(info.parentID)) ownSessions.add(info.id);
              continue;
            }

            if (evType === 'permission.asked' || evType === 'permission.updated') {
              if ((full || restricted) && ownSessions.has(props.sessionID))
                void replyPermission(baseUrl, args.cwd, evType, props, restricted);
              continue;
            }

            if (evType === 'message.part.updated') {
              const part = props.part;
              if (!part || part.sessionID !== sessionId) continue;
              // Strict gate, not "skip the check if unknown": the echoed
              // USER message (and its own text part, carrying the prompt
              // text back verbatim) always arrives BEFORE the assistant
              // message.updated that establishes the assistant message id —
              // live-verified. Treating "don't know the assistant id yet" as
              // "let it through" was a real bug caught live: the prompt
              // text itself got recorded as a text part and leaked out as
              // a fake final "assistant" message once nothing else claimed
              // to have already shown it.
              if (!roundMessages.has(part.messageID)) continue;
              if (part.type === 'tool') {
                for (const m of toolParts?.onPart(part) ?? []) yield m;
                continue;
              }
              if (!partTypes.has(part.id)) partOrder.push(part.id);
              partTypes.set(part.id, part.type);
              if (part.type === 'text' && typeof part.text === 'string') {
                partRawText.set(part.id, part.text);
              }
              continue;
            }

            if (evType === 'message.part.delta') {
              if (props.sessionID !== sessionId) continue;
              // Same strict gate as message.part.updated above.
              if (!roundMessages.has(props.messageID)) continue;
              if (props.field !== 'text') continue;
              if (partTypes.get(props.partID) !== 'text') continue;
              const raw = (partRawText.get(props.partID) ?? '') + (props.delta ?? '');
              partRawText.set(props.partID, raw);
              // Gated on streamPartials: when false, partVisible simply
              // never advances, so the final reconciliation below naturally
              // degrades to "reveal the whole finalStripped text per part"
              // — byte-for-byte the pre-streaming behavior session.ts
              // depends on.
              if (streamPartials) {
                const { chunk } = computeSafeChunk(raw, 0);
                const trimmed = chunk.replace(/\s+$/, '');
                const shown = partVisible.get(props.partID) ?? '';
                if (trimmed.length > shown.length) {
                  const increment = trimmed.slice(shown.length);
                  partVisible.set(props.partID, trimmed);
                  yield { type: 'assistant', session_id: sessionId, text: increment };
                }
              }
              continue;
            }

            if (evType === 'session.error') {
              const err = props.error;
              // An APIError's status and Retry-After let agent exec tell a 429 (rev 20).
              const status = err?.data?.statusCode ? ` (HTTP ${err.data.statusCode})` : '';
              const after = err?.data?.responseHeaders?.['retry-after'];
              throw new Error(
                `OpencodeAgentRunner: opencode session error${status}: ` +
                  (err?.data?.message ?? err?.name ?? JSON.stringify(err) ?? 'unknown error') +
                  (after ? ` (Retry-After: ${after})` : ''),
              );
            }
            // Everything else (busy session.status, plugin.*,
            // file.watcher.*, catalog.*, …) carries no signal this runner
            // acts on — drained, matching the previous implementation's own
            // "only text parts matter" scope.
          }

          // Final reconciliation, one texts[] entry per text part — matching
          // the previous implementation's per-part (not joined) granularity.
          // texts[] carries the RAW fence-intact text (parseToolCalls needs
          // the fence itself); the visible reveal below is the fence-stripped
          // remainder the incremental path hasn't already shown (normally
          // nothing — see antigravity-runner.ts's flushText for why an
          // unclosed fence must still leak through here unchanged).
          const texts: string[] = [];
          for (const partId of partOrder) {
            if (partTypes.get(partId) !== 'text') continue;
            const raw = partRawText.get(partId) ?? '';
            texts.push(raw);
            const finalStripped = raw.replace(TOOL_CALL_RE, '').trim();
            const shown = partVisible.get(partId) ?? '';
            const remainder =
              finalStripped.length > shown.length ? finalStripped.slice(shown.length) : undefined;
            if (remainder) yield { type: 'assistant', session_id: sessionId, text: remainder };
          }

          const malformed: string[] = [];
          const calls = parseToolCalls(texts, (raw, err) =>
            malformed.push(
              `[monomind] ignored malformed tool_call fence (${err}): ${raw.slice(0, 200)}`,
            ),
          );
          for (const note of malformed) {
            yield { type: 'assistant', session_id: sessionId, text: note };
          }
          if (calls.length === 0) break;

          const { results, note } = await runToolRound(args, calls, round);
          if (note) yield { type: 'assistant', session_id: sessionId, text: note };
          if (!results) break;
          nextPrompt = formatToolResults(calls, results);
        }

        // One result per mailbox prompt, matching the other runners' cadence
        // so session.ts' usage accounting and budget checks work unchanged.
        yield {
          type: 'result',
          session_id: sessionId,
          subtype: 'success',
          input_tokens: turnInputTokens,
          output_tokens: turnOutputTokens,
          cost_usd: runCost,
        };
      }
    } finally {
      unsubscribeAbort();
      releaseClock();
      scopedFetch.close();
      server?.stop();
      // Termination path: close the ephemeral server we spawned. (Attached
      // servers are the user's — never close those.) This also tears down
      // the event-stream connection.
      try {
        server?.close();
      } catch {
        /* best-effort */
      }
    }
  }
}
