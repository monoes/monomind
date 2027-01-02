// packages/@monomind/cli/src/orgrt/vercel-runner.ts
/**
 * VercelAgentRunner — AgentRunner impl backed by the Vercel AI SDK.
 *
 * Architecture: unlike Claude/Kimi/Codex which spawn subprocess binaries or
 * run the whole agent loop in-process via vendor SDKs, Vercel SDK is a thin
 * HTTP client over each vendor's native API. We compose the agent loop
 * manually via streamText + stopWhen: isStepCount(N), per Vercel v7 docs.
 *
 * Critical design decisions (see plan review §1-4):
 *   1. Session resume: Vercel is stateless; we persist messages to disk via
 *      VercelSessionStore and reload on resume. Every message a turn produced
 *      is kept — tool calls and their results too — and the history is
 *      compacted when it nears the context window (vercel-history.ts).
 *   2. Tool policy: every tool's execute() wraps args.canUseTool — bypassing
 *      it would defeat the per-role policy engine (denyTools, file scope, etc.)
 *      — and runs the input the policy returns (a capped Bash timeout).
 *   3. Cost: Vercel returns token usage but no USD. The runner prices the
 *      tokens itself only for a model the pricing table names exactly, on the
 *      vendor's own API; anything else reports no cost_usd (unknown, never 0).
 *   4. Mailbox consumption: Vercel's streamText takes a single prompt, not an
 *      async iterable. We loop over args.prompt, running one streamText per
 *      mailbox message and accumulating into messages[].
 *
 * A role with `builtin_tools: true` also gets Read/Write/Edit/Bash
 * (vercel-builtin-tools.ts); without it the role has only the org tools and
 * its tool_providers.
 *
 * Streaming: Vercel streams per-token text-delta events. The runner joins
 * them into one `assistant` message per model step (one org chat event,
 * #563) and yields the raw deltas only when extras.includePartialMessages
 * is set, like the other runners. Each tool call yields a `tool_use` and a
 * matching `tool_result`.
 */
import { resolve } from 'node:path';
import { getExactModelPrice } from '../pricing/model-pricing.js';
import { claudeSubscriptionOAuthError, vercelFactoryBaseUrl } from './agent-exec-provider.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from './agent-runner.js';
import { RUNNER_DATA_DIR_ENV } from './documents/runtime-isolation.js';
import { toolInputSchema } from './tool-fence.js';
import { buildBuiltinTools, clipMiddle } from './vercel-builtin-tools.js';
import { loadAiSdk, type VercelClientPool } from './vercel-client-pool.js';
import {
  type CallUsage,
  COMPACT_AT,
  compactHistory,
  DEFAULT_CONTEXT_WINDOW,
  errorText,
  needsCompaction,
  pruneToolOutputs,
  StepRecorder,
  type VercelMessage,
} from './vercel-history.js';
import { loadVercelProvider, VERCEL_PROVIDERS } from './vercel-providers.js';
import { VercelSessionStore } from './vercel-session-store.js';

export interface VercelRunnerArgs extends AgentRunArgs {
  /** Vendor slug from the provider config (e.g. 'glm', 'openai', 'deepseek'). */
  vendor?: string;
  /** The role's provider: its own block, or a named provider resolved from config. */
  providerConfig?: {
    kind?: string;
    vendor?: string;
    apiKeyEnv?: string;
    /** A named provider's key (`monomind providers configure`); never logged. */
    apiKey?: string;
    authToken?: string;
    baseUrl?: string;
  };
  /** The role's `builtin_tools`: add Read/Write/Edit/Bash. */
  builtinTools?: boolean;
  /** The role's adapter_config.context_window (tokens). */
  contextWindow?: number;
  /** run_config.bash_timeout_ms. */
  bashTimeoutMs?: number;
  /** #929 gap 2: optional client pool for persistent modes (`agent serve`). */
  clientPool?: VercelClientPool;
  /** #929 gap 2: caller profile scope for client pooling and session isolation. */
  profile?: string;
  /** #929 gap 2: caller conversation scope for session isolation. */
  conversation?: string;
}

/** Longest tool result handed back to the model: the claude runtime spills
 *  larger ones to a file (tool-spill.ts); here they are clipped in the middle. */
const MAX_TOOL_RESULT_CHARS = 100_000;

/** Vendors whose own API the pricing table's ids price. */
const PRICED_VENDORS = new Set(['openai', 'anthropic', 'google']);

/** Whether `VercelAgentRunner` can price a turn for this vendor, model and
 *  baseUrl (same rule as `run()`: openai/anthropic/google on their own API
 *  with an exact pricing-table entry for the resolved model). */
export function isVercelModelPriced(args: {
  vendor?: string;
  model?: string;
  baseUrl?: string;
}): boolean {
  const vendor = args.vendor ?? (args.baseUrl ? 'openai-compatible' : 'openai');
  if (!PRICED_VENDORS.has(vendor) || args.baseUrl) return false;
  const def = VERCEL_PROVIDERS[vendor];
  const modelId = args.model ?? def?.defaultModel;
  return !!modelId && getExactModelPrice(modelId) !== null;
}

export class VercelAgentRunner implements AgentRunner {
  async *run(args: VercelRunnerArgs): AsyncIterable<AgentMessage> {
    const cfg = args.providerConfig;
    // A base URL with no vendor is an OpenAI-compatible endpoint (Chat
    // Completions), not OpenAI's own Responses API.
    const vendor = args.vendor ?? cfg?.vendor ?? (cfg?.baseUrl ? 'openai-compatible' : 'openai');
    const def = VERCEL_PROVIDERS[vendor];
    if (!def) throw new Error(`VercelAgentRunner: unknown vendor "${vendor}"`);

    // Resolve API key from config or env (never from argv; explicit empty
    // string in args.env clears an inherited value rather than leaking it).
    const envVarName = cfg?.apiKeyEnv ?? def.envVar;
    const rawEnvVal = envVarName
      ? envVarName in args.env
        ? args.env[envVarName]
        : process.env[envVarName]
      : undefined;
    const baseUrl = vercelFactoryBaseUrl(vendor, cfg?.baseUrl, args.env);
    const credential =
      cfg?.apiKey?.trim() || cfg?.authToken?.trim() || rawEnvVal?.trim() || undefined;
    const oauthErr = claudeSubscriptionOAuthError(vendor, baseUrl, cfg, envVarName, rawEnvVal);
    if (oauthErr) throw new Error(`VercelAgentRunner: ${oauthErr}`);
    if (envVarName && !credential) {
      throw new Error(
        `VercelAgentRunner: missing API key for vendor "${vendor}": set ${envVarName} or run \`monomind providers configure -p ${vendor}\`.`,
      );
    }

    // Dynamic import / pooled client — fails with clear error if package missing
    const modelFactory = args.clientPool
      ? await args.clientPool.get(def, {
          credential,
          baseUrl,
          profile: args.profile,
        })
      : await loadVercelProvider(def, credential, baseUrl);
    const modelId = args.model ?? def.defaultModel;
    if (!modelId) {
      throw new Error(
        `VercelAgentRunner: no model specified for vendor "${vendor}". ` +
          `Set adapter_config.model in the role definition.`,
      );
    }
    const model = modelFactory(modelId);
    const shouldPrice = PRICED_VENDORS.has(vendor) && !cfg?.baseUrl;

    // Cached dynamic import of the Vercel AI SDK core.
    const ai = args.clientPool ? await args.clientPool.loadAiSdk() : await loadAiSdk();
    const { streamText, tool, isStepCount } = ai;

    // Session store for resume — org dir is set by session.ts via env
    // Sections orgs: the session store goes to the role's private directory, not the
    // org's shared sessions directory.
    const orgDir = args.env[RUNNER_DATA_DIR_ENV] ?? args.env.MONOMIND_ORG_DIR ?? args.cwd;
    const roleId = args.env.MONOMIND_ROLE_ID ?? 'default';
    const scope =
      args.profile || args.conversation
        ? { profile: args.profile, conversation: args.conversation }
        : undefined;
    const store = new VercelSessionStore(orgDir, roleId, args.resume, scope);
    let messages: VercelMessage[] = await store.load();

    const builtins = args.builtinTools
      ? buildBuiltinTools({
          cwd: args.cwd,
          env: args.env,
          // The shell never needs a model API key.
          hideEnv: [
            ...new Set([cfg?.apiKeyEnv, ...Object.values(VERCEL_PROVIDERS).map((d) => d.envVar)]),
          ].filter((k): k is string => !!k),
          authorityMask: args.authorityMask,
          signal: args.signal,
          bashTimeoutMs: args.bashTimeoutMs,
        })
      : [];
    const allTools = [...args.tools, ...builtins];
    const builtinNames = new Set(builtins.map((t) => t.name));

    // Calls the policy refused: their tool_result says denied, not failed.
    const denied = new Set<string>();
    // Build tools with policy gating — CRITICAL: every execute() must call
    // canUseTool before running the handler, otherwise denyTools / file scope
    // / fence guardrails are all silently bypassed.
    const buildTools = (): Record<string, any> => {
      const vercelTools: Record<string, any> = {};
      for (const t of allTools) {
        vercelTools[t.name] = tool({
          description: t.description,
          inputSchema: toolInputSchema(t),
          execute: async (
            input: Record<string, unknown>,
            options?: { toolCallId?: string },
          ): Promise<string> => {
            const callId = options?.toolCallId;
            // A built-in file tool's path is made absolute against the session cwd
            // first, so the policy checks exactly the file the handler opens.
            const checked =
              builtinNames.has(t.name) && typeof input.file_path === 'string'
                ? { ...input, file_path: resolve(args.cwd, input.file_path) }
                : input;
            let run = checked;
            if (args.canUseTool) {
              const decision = await args.canUseTool(t.name, checked, { toolUseId: callId });
              const refuse = (why: string): never => {
                if (callId) denied.add(callId);
                throw new Error(`Tool ${t.name} denied by policy: ${why}`);
              };
              if (decision && typeof decision === 'object' && 'behavior' in decision) {
                const d = decision as {
                  behavior: string;
                  message?: string;
                  updatedInput?: unknown;
                };
                if (d.behavior === 'deny') refuse(d.message ?? 'no reason');
                if (d.updatedInput && typeof d.updatedInput === 'object') {
                  run = d.updatedInput as Record<string, unknown>;
                }
              } else if (decision === false) {
                refuse('no reason');
              }
            }
            return clipMiddle((await t.handler(run)).text, MAX_TOOL_RESULT_CHARS);
          },
        });
      }
      return vercelTools;
    };

    const window = args.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const summarize = async (system: string, transcript: string) => {
      // Looked up when first needed: only a compaction calls it.
      const r = await ai.generateText({
        model,
        system,
        messages: [{ role: 'user', content: transcript }],
        abortSignal: args.signal,
      });
      return { text: String(r.text ?? ''), usage: callUsage(r.usage) };
    };
    // The input tokens of the last step: the context the next turn starts from.
    let lastInput: number | undefined;
    // Running USD total of this run() (runners report running totals).
    let runCost = 0;

    const streamPartials = args.extras?.includePartialMessages === true;

    // Mailbox turn-loop: streamText takes one prompt at a time. The mailbox
    // (args.prompt) is an async iterable of incoming messages; we consume
    // each one, run a full streamText turn, and accumulate history.
    try {
      for await (const userMsg of args.prompt) {
        const userText =
          typeof userMsg === 'string'
            ? userMsg
            : (userMsg?.message?.content ?? String(userMsg ?? ''));
        messages.push({ role: 'user', content: userText });

        let extra: CallUsage | undefined;
        if (needsCompaction(messages, window, lastInput)) {
          const c = await compactHistory(messages, window, summarize);
          if (c.removed) {
            messages = c.messages;
            extra = c.usage;
            lastInput = undefined;
            await store.save(messages);
          }
        }

        const hasTools = allTools.length > 0;
        const result = streamText({
          model,
          ...(args.systemPrompt ? { system: args.systemPrompt } : {}),
          messages,
          ...(hasTools
            ? {
                tools: buildTools(),
                stopWhen: isStepCount(args.maxTurns),
                // One long turn is never compacted (compaction runs between mailbox
                // messages): once a step's input nears the window, older tool outputs
                // in the turn are replaced by a note. Returned messages carry forward.
                prepareStep: ({ steps, messages: sent }: { steps: any[]; messages: any[] }) => {
                  const input = steps.at(-1)?.usage?.inputTokens;
                  return typeof input === 'number' && input >= window * COMPACT_AT
                    ? { messages: pruneToolOutputs(sent) }
                    : undefined;
                },
              }
            : {}),
          ...(args.extras?.noSdkRetries === true ? { maxRetries: 0 } : {}),
          // Abort hook (see AgentRunArgs.signal): no subprocess here, but
          // the SDK cancels the in-flight HTTP stream and stops issuing
          // further tool steps.
          abortSignal: args.signal,
        });

        const recorder = new StepRecorder();
        const started = new Map<string, number>();
        // #563: session-run.ts emits one org bus `chat` event per `assistant`
        // message, so deltas are joined into one message per model step, as
        // the claude/codex/aider runners do. Per-delta streaming stays for
        // callers that opt in (agent exec sets includePartialMessages).
        let stepText = '';
        // An 'error' or 'abort' part does not end fullStream: the stream still
        // closes normally, so the turn's failure is recorded here.
        let failure: string | undefined;
        const takeStepText = (): string => {
          const text = stepText;
          stepText = '';
          return text;
        };
        try {
          for await (const part of result.fullStream) {
            recorder.observe(part);
            // ai-sdk v7's text-delta stream part carries the chunk under `text`,
            // not `textDelta` — the latter is always undefined, which silently
            // concatenates the literal string "undefined" into assistantText.
            if (part.type === 'text-delta') {
              if (streamPartials) {
                yield { type: 'assistant', session_id: store.sessionId, text: part.text };
              } else {
                stepText += part.text;
              }
            } else if (part.type === 'tool-call') {
              started.set(part.toolCallId, Date.now());
              yield {
                type: 'tool_use',
                session_id: store.sessionId,
                tool_use_id: part.toolCallId,
                tool: part.toolName,
                text: part.toolName,
                input: (part.input ?? {}) as Record<string, unknown>,
              };
            } else if (part.type === 'tool-result' || part.type === 'tool-error') {
              const isError = part.type === 'tool-error';
              const since = started.get(part.toolCallId);
              yield {
                type: 'tool_result',
                session_id: store.sessionId,
                tool_use_id: part.toolCallId,
                tool: part.toolName,
                text: isError ? errorText(part.error) : outputText(part.output),
                is_error: isError,
                ...(isError && denied.has(part.toolCallId) ? { denied: true } : {}),
                ...(since !== undefined ? { duration_ms: Date.now() - since } : {}),
              };
            } else if (part.type === 'finish-step') {
              if (typeof part.usage?.inputTokens === 'number') lastInput = part.usage.inputTokens;
              // Saved per step, so a hard kill in a long turn keeps the record of
              // what its tools already did (the turn's end saves the SDK's own copy).
              await store.save([...messages, ...recorder.completed()]);
              if (stepText)
                yield { type: 'assistant', session_id: store.sessionId, text: takeStepText() };
            } else if (part.type === 'error') {
              failure ??= describeStreamError(part.error);
            } else if (part.type === 'abort') {
              failure ??= `vercel turn aborted${part.reason ? `: ${part.reason}` : ''}`;
            }
          }
        } catch (err) {
          // An aborted or failed turn still reports the text it got so far, once,
          // and keeps what its tools already did.
          if (stepText) {
            yield { type: 'assistant', session_id: store.sessionId, text: takeStepText() };
          }
          messages.push(...recorder.messages());
          await store.save(messages);
          throw err;
        }
        // A stream that ends without a finish-step (e.g. an 'abort' part).
        if (stepText) {
          yield { type: 'assistant', session_id: store.sessionId, text: takeStepText() };
        }

        messages.push(...(failure ? recorder.messages() : await turnMessages(result, recorder)));
        await store.save(messages);

        // Vercel SDK v4+: `result.usage` is a Promise that resolves only AFTER
        // the stream completes. Awaiting it here (post-fullStream drain) gives
        // the real token counts; without the await, `.inputTokens` would
        // be undefined and budgets would silently never enforce.
        // A failed stream's usage promise can reject; the failure is still reported.
        let usageRejected = false;
        const usage = failure
          ? await result.usage.catch(() => {
              usageRejected = true;
              return undefined;
            })
          : await result.usage;
        const turn = addUsage(callUsage(usage), extra);
        // Resolve per turn so a session spanning a scheduled rate change picks up the new rate.
        const price = shouldPrice ? getExactModelPrice(modelId) : null;
        if (price) {
          runCost +=
            turn.input * price.in +
            turn.output * price.out +
            turn.cacheRead * price.cr +
            turn.cacheWrite * price.cw;
        }
        const reportCost = price !== null && (!usageRejected || extra !== undefined);

        // `result.usage` is `totalUsage`; input_tokens is uncached (ADR-O001 D1).
        // cost_usd is this run()'s running total, omitted when unpriced or when
        // usage rejected with no known extra spend (e.g. compaction).
        yield {
          type: 'result',
          session_id: store.sessionId,
          subtype: failure ? 'error_during_execution' : 'success',
          input_tokens: turn.input,
          output_tokens: turn.output,
          ...(turn.cacheRead ? { cache_read_input_tokens: turn.cacheRead } : {}),
          ...(turn.cacheWrite ? { cache_creation_input_tokens: turn.cacheWrite } : {}),
          ...(reportCost ? { cost_usd: runCost } : {}),
          is_error: failure !== undefined,
          ...(failure ? { text: failure } : {}),
        };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') {
        throw new Error(
          `VercelAgentRunner requires the "${def.package}" package and "ai". ` +
            `Install them: npm install ai ${def.package}`,
        );
      }
      throw err;
    }
  }
}

/** Every message the turn's steps produced (the SDK reports them per step:
 *  `result.response.messages` holds the last step's only). */
async function turnMessages(result: any, recorder: StepRecorder): Promise<VercelMessage[]> {
  try {
    const steps = await result.steps;
    if (!Array.isArray(steps)) return recorder.messages();
    return steps.flatMap((s: any) => (s?.response?.messages ?? []) as VercelMessage[]);
  } catch {
    return recorder.messages();
  }
}

/** The ai SDK's LanguageModelUsage as the four billable quantities. */
function callUsage(u: any): CallUsage {
  const cacheRead = num(u?.inputTokenDetails?.cacheReadTokens);
  const cacheWrite = num(u?.inputTokenDetails?.cacheWriteTokens);
  const noCache = u?.inputTokenDetails?.noCacheTokens;
  const input =
    typeof noCache === 'number'
      ? noCache
      : Math.max(0, num(u?.inputTokens) - cacheRead - cacheWrite);
  return { input, output: num(u?.outputTokens), cacheRead, cacheWrite };
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function addUsage(a: CallUsage, b?: CallUsage): CallUsage {
  if (!b) return a;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  try {
    return JSON.stringify(output) ?? '';
  } catch {
    return String(output);
  }
}

/** The message of an ai-sdk stream 'error' part (an Error, an APICallError
 *  with a statusCode, a RetryError wrapping lastError, or a bare value). */
function describeStreamError(error: unknown): string {
  if (error instanceof Error) {
    const e = error as {
      statusCode?: unknown;
      lastError?: { statusCode?: unknown; message?: string };
      cause?: { statusCode?: unknown };
    };
    const status =
      typeof e.statusCode === 'number'
        ? e.statusCode
        : typeof e.lastError?.statusCode === 'number'
          ? e.lastError.statusCode
          : typeof e.cause?.statusCode === 'number'
            ? e.cause.statusCode
            : undefined;
    return status !== undefined ? `${error.message} (HTTP ${status})` : error.message;
  }
  return errorText(error);
}
