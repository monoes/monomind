// packages/@monomind/cli/src/orgrt/antigravity-runner-stream.ts
// `agy` subprocess streaming cursor (computeSafeChunk), per-turn stream reader
// (streamTurn), and turn-failure error builder (turnError).
import { randomUUID } from 'node:crypto';
import type { AgentRunArgs } from './agent-runner.js';
import type { AgyEvent, AgyStreamEvent, TurnOutcome } from './antigravity-runner-types.js';
import { maskedCommand } from './authority-mask.js';
import type { OrgEffortLevel } from './cost-tier.js';
import { classifyStderr } from './kimicode-runner.js';
import { NativeToolCalls } from './kimicode-runner-tools.js';
import { spawnRunnerProcess } from './process-group-spawn.js';
import { omitAnthropicManagedKeys } from './provider.js';
import { stepMeter } from './runner-usage.js';
import { TOOL_CALL_RE } from './tool-fence.js';

const TURN_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours, matching kimi/codex runners
/** #948: grace after `result` event for agy to exit cleanly before SIGTERM. */
export const POST_RESULT_GRACE_MS = 2_000;
/** #948: grace between SIGTERM and SIGKILL (shorter than agent-exec's 5s grace). */
export const KILL_GRACE_MS = 2_000;
/** #948: fail early if no `result` and no events arrive after the last step finished. */
export const POST_STEP_IDLE_MS = 300_000;

/** `agy --effort` accepts low|medium|high|max (agy --help): 'off' has no
 *  agy equivalent below low, and 'xhigh' rounds down rather than jumping to
 *  the most expensive level. */
const AGY_EFFORT: Record<OrgEffortLevel, string> = {
  off: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'max',
};

// The opening marker TOOL_CALL_RE looks for (see tool-fence.ts:
// /```tool_call\s*\n([\s\S]*?)```/g). computeSafeChunk matches on this
// literal substring rather than the full regex (including its \s*\n
// requirement) — a deliberate simplification: the only cost of being
// slightly less strict is that literal prose containing "```tool_call" not
// followed by a real fence body would be held back until the step ends,
// at which point it flushes as-is (matching TOOL_CALL_RE's own behavior
// for anything that never forms a complete, well-closed fence). That is
// an acceptable, self-correcting edge case for something the model is
// never instructed to write outside the real fence protocol.
const FENCE_OPEN = '```tool_call';

/**
 * Fence-boundary-aware incremental streaming cursor. Given the full text
 * accumulated so far for one in-progress agent_response step and how much
 * of it (from the start) has already been surfaced as visible text, returns
 * the additional prefix that is now also safe to surface, plus the new
 * high-water mark to pass back in on the next call.
 *
 * "Safe" means: never any part of an unclosed ```tool_call fence (its
 * content must never reach the user, complete or not — same as
 * TOOL_CALL_RE's own stripping), and never a trailing partial match of the
 * "```tool_call" opening marker itself, which could still complete into a
 * real fence as more text arrives on the next call. A complete fence found
 * along the way is skipped in its entirety — scanning resumes right after
 * its closing ``` — so the fence never appears in the returned chunk.
 *
 * Pure and only ever reads forward from flushedUpTo, so calling it once
 * per accumulated string or once per tiny incremental slice (as real
 * per-token deltas arrive) converges on the identical assembled output —
 * exercised directly in this file's own test suite.
 */
export function computeSafeChunk(
  text: string,
  flushedUpTo: number,
): { chunk: string; safeEnd: number } {
  let cursor = flushedUpTo;
  let visibleStart = flushedUpTo;
  let chunk = '';
  for (;;) {
    const openIdx = text.indexOf(FENCE_OPEN, cursor);
    if (openIdx === -1) {
      // No complete opening marker ahead. The tail might still be the
      // start of one forming — hold back the longest suffix of the
      // unscanned text that exactly matches a prefix of FENCE_OPEN.
      const tail = text.slice(cursor);
      let holdBack = 0;
      for (let n = Math.min(FENCE_OPEN.length - 1, tail.length); n > 0; n--) {
        if (FENCE_OPEN.startsWith(tail.slice(-n))) {
          holdBack = n;
          break;
        }
      }
      const safeEnd = text.length - holdBack;
      chunk += text.slice(visibleStart, safeEnd);
      return { chunk, safeEnd };
    }
    // Everything before the opening marker is safe.
    chunk += text.slice(visibleStart, openIdx);
    const closeIdx = text.indexOf('```', openIdx + FENCE_OPEN.length);
    if (closeIdx === -1) {
      // Opened but not yet closed — nothing from here on is safe yet.
      return { chunk, safeEnd: openIdx };
    }
    // Fully closed — skip the entire fence, keep scanning after it.
    cursor = closeIdx + 3;
    visibleStart = cursor;
  }
}

/**
 * Run one `agy` invocation and stream its stream-json output
 * INCREMENTALLY: each parsed event is yielded as soon as its line arrives
 * on stdout (see antigravity-runner.ts's header "Streaming / liveness" note
 * for why buffering until process exit was a bug). End-of-turn facts (exit
 * code, stderr tail, conversation id, usage, error, timeout flag) are
 * written into `outcome`, which the caller reads after this generator
 * completes.
 */
export async function* streamTurn(
  bin: string,
  prompt: string,
  conversationId: string | undefined,
  args: AgentRunArgs,
  outcome: TurnOutcome,
): AsyncGenerator<AgyStreamEvent> {
  // ARG ORDER (from agy headless docs; monoes/mono-agent-src#1961):
  //   agy --input-format stream-json --output-format stream-json
  //       [--model X] [--effort L] [--dangerously-skip-permissions]
  //       [--continue | --conversation <id>]
  // Prompt is written as one NDJSON `user` event on stdin instead of `-p <prompt>`
  // so prompts >128 KiB don't fail with E2BIG on Linux (MAX_ARG_STRLEN).
  const cliArgs: string[] = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (args.model) cliArgs.push('--model', args.model);
  if (args.effort) cliArgs.push('--effort', AGY_EFFORT[args.effort]);
  // #482 `--sandbox restricted` (any access mode): no skip, so agy's own
  // rules auto-deny what they would ask about (shell, file writes outside
  // the temp dir — agy 1.2.13, checked live).
  if (args.sandbox !== 'restricted') cliArgs.push('--dangerously-skip-permissions');
  if (conversationId) {
    cliArgs.push('--conversation', conversationId);
  }

  // Process-group leader under --access full, so cancel reaches the whole
  // tree and agent exec can report background_pids (process-group-spawn.ts).
  const proc = spawnRunnerProcess(
    ...maskedCommand(args.authorityMask, bin, cliArgs),
    {
      cwd: args.cwd,
      // o-18: ambient ANTHROPIC_* creds never belong to a non-Anthropic
      // vendor CLI; an explicit value in args.env still wins below.
      env: { ...omitAnthropicManagedKeys(process.env), ...args.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
    args,
  );
  const child = proc.child;
  // Ignore stdin EPIPE if the child exits early or fails to spawn.
  child.stdin?.on?.('error', () => {});
  child.stdin?.write(
    `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`,
  );
  child.stdin?.end();

  let stderrTail = '';
  child.stderr?.on('data', (c: Buffer) => {
    stderrTail = (stderrTail + c.toString()).slice(-4000);
  });

  // Attach the exit promise BEFORE consuming stdout: on a spawn failure
  // (ENOENT, bad binary) the 'error' event fires almost immediately.
  let childClosed = false;
  let killStarted = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const clearKillTimer = (): void => {
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
  };
  const exitPromise = new Promise<number>((res, rej) => {
    child.on('error', (err) => {
      childClosed = true;
      clearKillTimer();
      rej(err);
    });
    child.on('close', (code) => {
      childClosed = true;
      clearKillTimer();
      res(code ?? 1);
    });
  });
  exitPromise.catch(() => {});

  // SIGTERM→SIGKILL escalation shared by turn timeout, post-step idle timeout,
  // abort signal, post-result shutdown, and abandoned-stream cleanup (#948).
  const killChild = (graceMs = KILL_GRACE_MS): void => {
    if (killStarted || childClosed) return;
    killStarted = true;
    try {
      proc.target.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    killTimer = setTimeout(() => {
      killTimer = undefined;
      if (childClosed) return;
      try {
        proc.target.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      // A grandchild can keep the pipes open past agy's death, and 'close'
      // (awaited below) would then wait on it.
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
    }, graceMs);
    killTimer.unref?.();
  };

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killChild();
  }, TURN_TIMEOUT_MS);

  let idleTimedOut = false;
  let postStepIdleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearPostStepIdle = (): void => {
    if (postStepIdleTimer) {
      clearTimeout(postStepIdleTimer);
      postStepIdleTimer = undefined;
    }
  };
  const armPostStepIdle = (): void => {
    clearPostStepIdle();
    postStepIdleTimer = setTimeout(() => {
      postStepIdleTimer = undefined;
      idleTimedOut = true;
      killChild();
    }, POST_STEP_IDLE_MS);
    postStepIdleTimer.unref?.();
  };

  const onAbort = (): void => {
    killChild();
  };
  if (args.signal?.aborted) {
    onAbort();
  } else {
    args.signal?.addEventListener('abort', onAbort, { once: true });
  }
  const unsubscribeAbort = (): void => {
    args.signal?.removeEventListener('abort', onAbort);
  };

  // Incremental text streaming is opt-in via extras, not unconditional:
  // this runner has two independent consumers, exactly like
  // ClaudeAgentRunner (agent-runner.ts) — see its own header comment for
  // the full reasoning, which applies here verbatim. agent-exec.ts (the
  // Agent Exec Protocol) wants incremental `assistant` messages — its
  // protocol doc documents the `assistant` frame as "Incremental
  // assistant text ... callers append" — and sets this unconditionally
  // for every runtime. session.ts (the org runtime) treats each
  // `assistant` AgentMessage as ONE COMPLETE STEP: it feeds the full text
  // into StateDetector's regex pattern-matching and emits ONE org
  // chat-bus event per step. session.ts never sets extras in production
  // (only its `_orgTest` test seam does, and only when no real runner is
  // configured), so leaving this opt-in keeps the org runtime unchanged
  // for antigravity-backed roles too — not just Claude's.
  const streamPartials = args.extras?.includePartialMessages === true;

  let lastConversationId: string | undefined = conversationId;
  // Per-token text_delta fragments are accumulated per agent_response step
  // (pendingText, raw, fences intact) so fence stripping at flush time
  // always sees the complete text — a per-token delta could split a
  // ```tool_call fence across events. rawText bookkeeping (what
  // parseToolCalls sees) is therefore still computed exactly once per
  // step, at the same DONE/step-change/end-of-stream boundaries as
  // before. visibleSoFar decouples FROM that: it is the fence-safe
  // prefix of pendingText already shown to the user (via computeSafeChunk
  // — see its header for the safety definition), and lets emitVisible()
  // stream new safe text live, mid-step, instead of waiting for the
  // step's rawText flush. When !streamPartials, emitVisible() is simply
  // never called (see its two call sites below) — visibleSoFar then stays
  // '' for the whole step, so flushText()'s own diff naturally degrades to
  // "reveal the whole finalStripped text", byte-for-byte the pre-streaming
  // behavior, with no separate code path needed for that case.
  // agy's tool steps: an ACTIVE step_update starts a call and the DONE one
  // for the same step_index ends it with the tool's output (verified live).
  // agy has no call id of its own, so the id is the step index under a
  // per-invocation prefix (step indexes are not unique across invocations).
  const tools = new NativeToolCalls();
  const callPrefix = `agy_${randomUUID().slice(0, 8)}_`;
  let pendingText = '';
  let pendingStepIndex: number | undefined;
  let visibleSoFar = '';
  let sawStreamedText = false;
  let resultResponse: string | undefined;
  let sawResult = false;
  let stepsSettled = false; // the last step finished and none is running
  const activeSteps = new Set<number | string>();

  // Stream any NEWLY safe text since the last call, as its own event
  // (rawText intentionally omitted — this must never feed rawTexts,
  // which needs one accumulated-per-step string, not fragments).
  // Recomputes computeSafeChunk(pendingText, 0) from scratch each call
  // rather than tracking a raw-text cursor: computeSafeChunk's chunk is
  // provably prefix-stable as pendingText grows (exercised directly by
  // this file's own "handles a fence delivered across many small
  // incremental calls" test), so diffing against visibleSoFar is both
  // correct and — for chat-sized text — cheap enough not to matter.
  const emitVisible = (): AgyStreamEvent | null => {
    const { chunk } = computeSafeChunk(pendingText, 0);
    // Trailing whitespace is held back rather than shown immediately:
    // it might be interior (more text follows, e.g. the blank line
    // before a fence) or truly trailing (nothing follows, and old
    // behavior's whole-text `.trim()` would have dropped it) — which
    // one it is isn't known until the step ends, so flushText's own
    // finalStripped diff (also `.trim()`-ed) is what ultimately
    // resolves it, one way or the other.
    const trimmed = chunk.replace(/\s+$/, '');
    if (trimmed.length <= visibleSoFar.length) return null;
    const increment = trimmed.slice(visibleSoFar.length);
    visibleSoFar = trimmed;
    return { kind: 'assistant', text: increment, conversationId: lastConversationId };
  };

  // Flush the accumulated agent_response text as one assistant event:
  // rawText is the full accumulated text (fence parsing's input, UNCHANGED
  // from before incremental streaming existed), text is whatever fence-safe
  // content hasn't already been streamed by emitVisible (undefined once
  // emitVisible has already shown everything there is to show). Using the
  // same TOOL_CALL_RE + trim as the old single-shot design — rather than
  // computeSafeChunk — for this final reveal is deliberate: an unclosed
  // fence must still leak through unchanged at true end-of-stream (matching
  // TOOL_CALL_RE leaving it untouched — computeSafeChunk withholds it
  // forever, since it can never be told a step is truly over), and
  // trailing whitespace must still be dropped exactly the way the old
  // whole-text `.trim()` dropped it.
  const flushText = (): AgyStreamEvent[] => {
    if (!pendingText) return [];
    const raw = pendingText;
    const finalStripped = raw.replace(TOOL_CALL_RE, '').trim();
    const remainder =
      finalStripped.length > visibleSoFar.length
        ? finalStripped.slice(visibleSoFar.length)
        : undefined;
    pendingText = '';
    pendingStepIndex = undefined;
    visibleSoFar = '';
    return [
      { kind: 'assistant', rawText: raw, text: remainder, conversationId: lastConversationId },
    ];
  };

  // #550: a step's usage is that step's own model call (runner-usage.ts's
  // stepMeter), reported once per step_index after the step's own events.
  const stepGrowth = stepMeter();
  let unindexed = 0; // a report without a step_index counts on its own
  const withUsage = (ev: AgyEvent): AgyStreamEvent[] => {
    const events = handleEvent(ev);
    const u = ev.event === 'step_update' ? ev.step_update?.usage : undefined;
    const used =
      u &&
      stepGrowth(ev.step_update?.step_index ?? `unindexed-${++unindexed}`, {
        input: u.input_tokens,
        output: u.output_tokens,
        cached: u.cache_read_tokens,
      });
    if (used) events.push({ kind: 'usage', usage: used, conversationId: lastConversationId });
    return events;
  };

  // Normalize one parsed wire event: capture the conversation id from ANY
  // event that carries it (resume needs it on the next turn), record result
  // envelope state, and return the AgyStreamEvents to yield (zero, one, or
  // — on a step-index change that both flushes the old step AND streams
  // the new step's first delta — two).
  // init and other event kinds matter only for the conversation id.
  const handleEvent = (ev: AgyEvent): AgyStreamEvent[] => {
    const cid = ev.conversation_id ?? ev.step_update?.conversation_id ?? ev.result?.conversation_id;
    if (cid) lastConversationId = cid;

    const events: AgyStreamEvent[] = [];

    if (ev.event === 'step_update' && ev.step_update) {
      const step = ev.step_update;
      const stepKey = step.step_index ?? step.step_type ?? 'step';
      if (step.state === 'ACTIVE') {
        activeSteps.add(stepKey);
        stepsSettled = false;
      } else if (step.state === 'DONE') {
        activeSteps.delete(stepKey);
        stepsSettled = activeSteps.size === 0 && step.step_type !== 'user_input';
      }
      if (step.step_type === 'agent_response') {
        if (
          pendingStepIndex !== undefined &&
          step.step_index !== undefined &&
          step.step_index !== pendingStepIndex
        ) {
          // A new response step started — flush the previous one. rawText
          // bookkeeping timing is UNCHANGED from before incremental
          // streaming: still exactly one flush for the OLD step here: the
          // new step's own delta (if any) just joins pendingText for a
          // LATER event to flush, same as before.
          events.push(...flushText());
          pendingStepIndex = step.step_index;
          if (typeof step.text_delta === 'string') {
            sawStreamedText = true;
            pendingText += step.text_delta;
            if (streamPartials) {
              const inc = emitVisible();
              if (inc) events.push(inc);
            }
          }
          return events;
        }
        if (step.step_index !== undefined) pendingStepIndex = step.step_index;
        if (typeof step.text_delta === 'string') {
          sawStreamedText = true;
          // A DONE step can carry the step's FULL text after ACTIVE
          // deltas streamed the same content per-token — replace
          // instead of double-appending when the accumulated text is
          // a prefix of the DONE payload.
          if (step.state === 'DONE' && pendingText && step.text_delta.startsWith(pendingText)) {
            pendingText = step.text_delta;
          } else {
            pendingText += step.text_delta;
          }
        }
        if (step.state === 'DONE') {
          events.push(...flushText());
        } else if (streamPartials) {
          const inc = emitVisible();
          if (inc) events.push(inc);
        }
        return events;
      } else if (step.step_type === 'tool' && step.tool_info?.name) {
        const name = step.tool_info.name.slice(0, 200);
        const rawInput = step.tool_info.parameters ?? step.tool_info.args ?? {};
        const id = `${callPrefix}${step.step_index ?? 'x'}`;
        const native =
          step.state === 'DONE'
            ? tools.end(id, step.tool_info.output ?? '', false, lastConversationId, {
                name,
                rawInput,
              })
            : [tools.start(id, name, rawInput, lastConversationId)].filter((m) => m !== null);
        if (native.length > 0) {
          events.push({ kind: 'native', native, conversationId: lastConversationId });
        }
        return events;
      }
    } else if (ev.event === 'result' && ev.result) {
      sawResult = true;
      const result = ev.result;
      if (result.status && result.status !== 'SUCCESS') {
        outcome.error = result.error ?? `status: ${result.status}`;
      }
      if (result.usage) {
        outcome.inputTokens = result.usage.input_tokens ?? 0;
        outcome.outputTokens = result.usage.output_tokens ?? 0;
        outcome.cachedInputTokens = result.usage.cache_read_tokens ?? 0;
      }
      if (result.response) resultResponse = result.response;
    }
    return events;
  };

  try {
    // Immediate liveness yield: session.ts races the FIRST pull against a
    // 4-minute silent-stream watchdog, and the model's first event can
    // itself take minutes (long thinking chains, large file reads).
    // Yielding at spawn wins that race deterministically instead of
    // depending on agy's latency.
    yield { kind: 'tool', toolName: 'turn started', conversationId };

    let buf = '';
    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        clearPostStepIdle();
        buf += chunk.toString();
        const parts = buf.split('\n');
        buf = parts.pop() ?? '';
        for (const line of parts) {
          const trimmed = line.trim();
          if (!trimmed?.startsWith('{')) continue;
          let ev: AgyEvent;
          try {
            ev = JSON.parse(trimmed) as AgyEvent;
          } catch {
            continue;
          }
          for (const out of withUsage(ev)) yield out;
          if (sawResult) break;
        }
        if (sawResult) break;
        // Armed only while waiting on agy, never while the consumer holds a yield.
        if (stepsSettled) armPostStepIdle();
      }
    } catch (err) {
      if (!killStarted) throw err; // our own kill destroyed the pipe
    }
    if (!sawResult) {
      const tail = buf.trim();
      if (tail?.startsWith('{')) {
        try {
          for (const out of withUsage(JSON.parse(tail) as AgyEvent)) yield out;
        } catch {
          /* not JSON, skip */
        }
      }
    }

    // Flush any trailing text whose DONE boundary never arrived.
    for (const flushed of flushText()) yield flushed;

    // Fallback for agy versions that only return result.response (no
    // streaming): surface it as the turn's assistant text.
    if (!sawStreamedText && resultResponse) {
      const stripped = resultResponse.replace(TOOL_CALL_RE, '').trim();
      yield {
        kind: 'assistant',
        rawText: resultResponse,
        text: stripped || undefined,
        conversationId: lastConversationId,
      };
    }

    // #948: one prompt means one turn — after `result`, give agy ~2 s to exit
    // cleanly, then escalate SIGTERM → SIGKILL so a shutdown hang never loses
    // the finished answer or leaks a process.
    if (sawResult) {
      if (!childClosed) {
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exitPromise.catch(() => {}),
          new Promise<void>((r) => {
            graceTimer = setTimeout(r, POST_RESULT_GRACE_MS);
            graceTimer.unref?.();
          }),
        ]);
        if (graceTimer) clearTimeout(graceTimer);
        if (!childClosed) killChild();
      }
    }
  } finally {
    clearTimeout(timer);
    clearPostStepIdle();
    unsubscribeAbort();
    proc.stop();
    // Not `child.exitCode`: an exited child is not closed while pipes are held.
    if (!childClosed) {
      killChild();
      await exitPromise.catch(() => {});
    }
  }

  const exitCode = await exitPromise;
  clearKillTimer();
  outcome.conversationId = lastConversationId;
  // #948: success comes from result.status, not the exit code: we end a stuck
  // child, and one still writing dies on the stdout we stopped reading.
  outcome.exitCode = sawResult && !outcome.error ? 0 : exitCode;
  outcome.stderrTail = stderrTail;
  outcome.timedOut = timedOut;
  outcome.idleTimedOut = idleTimedOut;
}

/** Build the actionable error for a failed agy turn. */
export function turnError(outcome: TurnOutcome, round: number, _bin: string): Error {
  if (outcome.timedOut) {
    return new Error(
      `AntigravityAgentRunner: agy turn (tool round ${round}) exceeded the ${Math.round(TURN_TIMEOUT_MS / 60000)}min ` +
        `turn timeout and was killed.${outcome.stderrTail ? ` stderr: ${outcome.stderrTail.slice(-500)}` : ''}`,
    );
  }
  if (outcome.idleTimedOut) {
    return new Error(
      `AntigravityAgentRunner: agy turn (tool round ${round}) produced no result event for ` +
        `${Math.round(POST_STEP_IDLE_MS / 1000)}s after the last step finished and was killed.` +
        `${outcome.stderrTail ? ` stderr: ${outcome.stderrTail.slice(-500)}` : ''}`,
    );
  }
  // Fatal provider errors (auth/permission/quota — classified from the result
  // envelope's error string AND stderr): report what actually happened, and
  // tag the error so the daemon does NOT restart into the same guaranteed
  // failure (a restart on quota exhaustion can only hang or fail again).
  const cls = classifyStderr(`${outcome.error ?? ''}\n${outcome.stderrTail}`);
  if (cls.fatal) {
    const err = new Error(
      `AntigravityAgentRunner: FATAL provider error (${cls.label}) on turn ${round} — not retrying.` +
        (outcome.error ? ` error: ${outcome.error}` : '') +
        (outcome.stderrTail ? ` stderr: ${outcome.stderrTail.slice(-500)}` : ''),
    );
    (err as Error & { fatal?: boolean }).fatal = true;
    return err;
  }
  return new Error(
    `AntigravityAgentRunner: agy failed (exit ${outcome.exitCode})` +
      (outcome.error ? `: ${outcome.error}` : '') +
      (outcome.stderrTail ? `\nstderr: ${outcome.stderrTail.slice(-500)}` : ''),
  );
}
