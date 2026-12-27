// packages/@monomind/cli/src/orgrt/session-stream.ts
// Extracted from session-run.ts — opening one role session's runner stream:
// the AgentRunner.run() arguments and the silent-first-pull guard.
import { homedir } from 'node:os';
import type { ResolvedAccess } from './access-grant.js';
import { AcpAgentRunner } from './acp-runner.js';
import { fullAccessCanUseTool } from './agent-exec-access.js';
import type { AgentMessage, AgentRunner, OrgToolDef } from './agent-runner.js';
import { ClaudeAgentRunner } from './agent-runner.js';
import {
  CLAUDE_SANDBOX_CWD_ENV,
  claudeBashTimeoutEnv,
  claudeSandboxCwdNote,
} from './bash-timeout.js';
import { contextSurface } from './context-surface.js';
import type { OrgEffortLevel, resolveRoleCostTier } from './cost-tier.js';
import { type AwakeTimer, awakeTimeout } from './host-suspend.js';
import type { OrgUserMessage, StreamOptions } from './mailbox.js';
import { NOTES_BUDGET, readNotes, selectNotes } from './notes.js';
import { toolchainRoleEnv } from './operator-toolchain-paths.js';
import { orgBrowserLeasesDir } from './org-browsers.js';
import {
  MAX_PACKET_CHARS,
  mapStream,
  messageText,
  recordGeneration,
  withMessageText,
} from './packet.js';
import { resolveProviderEnv, type resolveRoleProvider } from './provider.js';
import type { resolveRoleGitEnforcement, roleAuthorityMask } from './role-sandbox.js';
import { roleTmpEnv } from './role-tmpdir.js';
import { MAX_DIGEST_CHARS } from './rotation-digest.js';
import { INTERRUPT_GRACE_MS } from './runner-usage.js';
import { gatedCanUseTool } from './session-gate.js';
import { rolePromptFor } from './session-prompt.js';
import type { SessionOpts } from './session-types.js';
import { sessionTokenBudget, sessionUsdBudget } from './session-usage.js';
import { toolSpillDirFor } from './tool-spill.js';

/** How long an SDK stream may stay open with zero messages before we say so.
 *  Comfortably longer than a slow first turn, shorter than the idle watchdog's
 *  10-minute window so the specific cause is reported before the generic
 *  "boss appears hung". */
const SILENT_SESSION_MS = 4 * 60_000;

/** The AgentRunner.run() arguments for one session, built by runOneSession. */
export function sessionRunArgs(
  opts: SessionOpts,
  s: {
    runner: AgentRunner;
    tools: OrgToolDef[];
    streamOpts: StreamOptions | undefined;
    gitEnforcement: ReturnType<typeof resolveRoleGitEnforcement>;
    model: string | undefined;
    tier: ReturnType<typeof resolveRoleCostTier>;
    /** The tier's effort, else the runtime's default (defaultRoleEffort). */
    effort: OrgEffortLevel | undefined;
    prov: ReturnType<typeof resolveRoleProvider>;
    resume: string | undefined;
    resumedUsage?: { input: number; output: number; cacheRead: number; cacheCreation: number };
    authorityMask: ReturnType<typeof roleAuthorityMask>;
    abort: AbortController;
    /** #365: resolved by session-run.ts's resolveRoleAccess before this
     *  session's git enforcement/authority mask are built. Absent/`'scoped'`
     *  reproduces every field below byte-for-byte. */
    resolvedAccess?: ResolvedAccess;
    /** Sections orgs: the variables that point a non-Claude runner at its role's private directory (documents/runtime-isolation.ts). */
    runtimeEnv?: Record<string, string>;
    /** The role's Monomind Mesh name and unread mail (mesh/managed-presence.ts), appended to its system prompt. */
    meshNote?: string;
    /** codex only: filtered policy.sandbox.allowWrite (codex-write-roots.ts). */
    writableRoots?: string[];
    /** Host-side egress allowlist proxy env (HTTP_PROXY/HTTPS_PROXY/NO_PROXY) when policy.network is set. */
    egressEnv?: Record<string, string>;
    /** Called whenever the mailbox yields a user prompt message (for chat span duration). */
    onPromptYield?: (content: string, meta: { hasNewMail: boolean; uuid: string }) => void;
  },
): Parameters<AgentRunner['run']>[0] {
  const { org, role, policy, mailbox, cwd } = opts;
  const {
    runner,
    tools,
    streamOpts,
    gitEnforcement,
    model,
    tier,
    effort,
    prov,
    resume,
    authorityMask,
    abort,
    resolvedAccess,
    runtimeEnv,
    meshNote,
    writableRoots,
    egressEnv,
  } = s;
  const fullAccess = resolvedAccess?.access === 'full';
  return {
    tools,
    // No options = the pre-D3 stream, exactly. An org on the Phase 2 context
    // surface also records the first message of each fresh SDK session
    // (packet.ts) and, with notes: true, starts it with the role's notes
    // (notes.ts); a resumed session is left alone.
    prompt: ((): AsyncIterable<OrgUserMessage> => {
      const surface = contextSurface(opts.def);
      // When a fresh session's first packet carries a pending rotation digest
      // or notes, reserve their budget out of MAX_PACKET_CHARS so merging
      // extra queued messages cannot crowd them out (at least one message is
      // still always taken).
      let firstMergeMaxChars = streamOpts?.firstMergeMaxChars;
      if (surface.enabled && resume === undefined && streamOpts?.mergeQueued) {
        const pendingDigest = opts.sessionCap?.rotation(MAX_DIGEST_CHARS)?.digest ?? '';
        const digestReserve = pendingDigest ? pendingDigest.length + 2 : 0;
        const notesBlock =
          surface.notes && opts.orgDir
            ? selectNotes(readNotes(opts.orgDir, role.id), NOTES_BUDGET).block
            : '';
        const notesReserve = notesBlock ? notesBlock.length + 2 : 0;
        const reserve = digestReserve + notesReserve;
        if (reserve > 0) {
          const budget = Math.max(0, MAX_PACKET_CHARS - reserve);
          firstMergeMaxChars =
            firstMergeMaxChars !== undefined ? Math.min(firstMergeMaxChars, budget) : budget;
        }
      }
      // onYield lives in the mailbox: another stream wrapper here would delay every prompt.
      const raw = mailbox.stream('', {
        ...streamOpts,
        ...(firstMergeMaxChars !== undefined ? { firstMergeMaxChars } : {}),
        onYield: s.onPromptYield,
      });
      if (!surface.enabled) return raw;
      return mapStream(raw, (m, index) => {
        const original = messageText(m);
        opts.sessionCap?.admit(original);
        if (index > 0 || resume !== undefined) return m;
        // A fresh session's first message: the rotation digest (when one is owed),
        // then the role's notes, then the packet; together within the limit on a
        // first message's variable parts.
        let text = original;
        const parts: string[] = [];
        const rotation = opts.sessionCap?.rotation(
          Math.max(0, Math.min(MAX_DIGEST_CHARS, MAX_PACKET_CHARS - original.length - 2)),
        );
        if (rotation?.digest) parts.push(rotation.digest);
        let notes: { entries: number; omitted: number; block: string } | undefined;
        if (surface.notes && opts.orgDir) {
          const used = parts.reduce((n, p) => n + p.length + 2, 0);
          const room = Math.min(NOTES_BUDGET, MAX_PACKET_CHARS - original.length - 2 - used);
          const sel = selectNotes(readNotes(opts.orgDir, role.id), room);
          if (sel.block) parts.push(sel.block);
          notes = { entries: sel.included.length, omitted: sel.omitted, block: sel.block };
        }
        if (parts.length) text = `${parts.join('\n\n')}\n\n${original}`;
        recordGeneration(opts.bus.dir, {
          role: role.id,
          task_key: opts.contextKey ?? '_role',
          first: text,
          notes,
          ...(rotation?.digest ? { rotation } : {}),
        });
        if (rotation?.digest) opts.sessionCap?.rotationApplied();
        return text === original ? m : withMessageText(m, text);
      });
    })(),
    systemPrompt: [
      rolePromptFor(opts),
      gitEnforcement.claudeRestrictions?.sandbox ? claudeSandboxCwdNote(cwd) : '',
      meshNote ?? '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    model,
    cwd,
    effort,
    env: {
      ...resolveProviderEnv(prov.cfg),
      // #480: the session's private TMPDIR. Right after the inherited env so
      // any overlay below that sets TMPDIR itself keeps its explicit value.
      ...roleTmpEnv(opts.roleTmpdir),
      // #527: the pnpm home is read-only to roles, and pnpm keeps its store
      // there by default: a role's store goes beside it, and pnpm does not
      // self-install into it.
      ...toolchainRoleEnv(homedir(), process.env),
      // Sections orgs: this role's runner keeps its native copies in a private
      // directory (HOME, or the CLI's own config variable), never the shared one.
      ...runtimeEnv,
      // D8: how a NON-Claude provider expresses the tier's effort level.
      // Empty for Claude (handled natively by ClaudeAgentRunner) and for a
      // provider that declares no mechanism — which simply ignores effort.
      ...(tier?.env ?? {}),
      // Claude Code's 2-minute Bash default is too short for org work.
      ...(runner instanceof ClaudeAgentRunner
        ? claudeBashTimeoutEnv(opts.def?.run_config?.bash_timeout_ms)
        : {}),
      // Custom-endpoint providers (named-provider path): pin the engine's
      // model env so background/haiku tasks also route to the endpoint's
      // model instead of erroring on an Anthropic-only default.
      ...(prov.cfg?.authToken ? { ANTHROPIC_MODEL: model, ANTHROPIC_SMALL_FAST_MODEL: model } : {}),
      ...gitEnforcement.env,
      ...egressEnv,
      ...(gitEnforcement.claudeRestrictions?.sandbox ? CLAUDE_SANDBOX_CWD_ENV : {}),
      // No MONOMIND_HOOK_QUIET / MONOMIND_GRAPH_GATE / MONOMIND_SDK_AGENT
      // here (#249): every CLI hands this env to its shell tool, so they
      // reached every command the role ran and silently muted monomind's
      // own hooks, graph gate and tests inside the role. ClaudeAgentRunner
      // loads no filesystem hooks (settingSources: []). The codex/kimi/
      // opencode hook bridges generated by `monomind init` read the
      // MONOMIND_ORG_ROLE marker below and set the quieting vars on the
      // hook-handler process they spawn — hooks stay quiet, commands don't.
      //
      // Per-role scoping for runners that persist state under the org dir
      // (VercelAgentRunner session files). Without these, session files would
      // land in args.cwd (project root for workspace:'repo') under the literal
      // 'default' roleId, polluting the repo and making files unattributable.
      MONOMIND_ORG_DIR: opts.orgDir ?? opts.cwd,
      MONOMIND_ROLE_ID: role.id,
      // M1: attribution for anything the role runs (C-16).
      MONOMIND_ORG_NAME: org,
      MONOMIND_ORG_ROLE: role.id,
      ...(opts.run ? { MONOMIND_ORG_RUN: opts.run } : {}),
      ...(opts.orgRoot ? { MONOMIND_ORG_ROOT: opts.orgRoot } : {}),
      MONOMIND_ORG_BROWSER_LEASES_DIR: orgBrowserLeasesDir(
        opts.orgRoot ?? opts.cwd,
        opts.roleTmpdir,
      ),
    },
    maxTurns: opts.maxTurns ?? 30,
    maxToolRounds: role.max_tool_rounds ?? opts.def?.run_config?.max_tool_rounds,
    resume,
    ...(s.resumedUsage ? { resumedUsage: s.resumedUsage } : {}),
    claudeRestrictions: gitEnforcement.claudeRestrictions,
    authorityMask,
    ...(writableRoots ? { writableRoots } : {}),
    // ADR-O001 D2: tool results are 76% of a role's context mass and nothing
    // bounded them. Under the ORG STATE dir (never the workspace cwd, which
    // may be the repo), and under orgRoot — which file-roots.ts already
    // makes readable to the role's file tools and role-sandbox.ts already
    // makes readable to Bash — so the path in the digest actually resolves
    // when the role decides it needs the full text.
    toolSpillDir: toolSpillDirFor(opts.orgDir ?? opts.cwd, role.id),
    // #365: a role whose access resolved to 'full' this session gets the
    // SAME canUseTool agent-exec.ts's `--access full` uses — every call is
    // allowed (still observed: coverEveryToolCall/ToolActivityTracker below
    // both read the message stream, not this function). Every other role's
    // canUseTool is byte-identical to before this issue.
    canUseTool: fullAccess
      ? fullAccessCanUseTool
      : gatedCanUseTool(
          policy,
          opts.beforeTool,
          role.id,
          opts.fence,
          opts.onDecision
            ? (toolName, _input, decision, kind) =>
                opts.onDecision?.(role.id, toolName, decision.message ?? 'denied', kind)
            : undefined,
          opts.hasPendingGate,
        ),
    // test seam forwarded through extras: lets the scripted fake SDK
    // (test-loop.ts) drive org_send and tool calls through the real
    // deliver/policy paths; the real SDK ignores it. #365 additionally asks
    // ClaudeAgentRunner for the rich 'tool_use' start event (agent-runner-
    // claude.ts's `emitToolUse`) so a full-access role's tool_activity bus
    // events (session-run.ts) get real start/end pairs, without opting a
    // scoped role into anything.
    extras:
      opts.runner && !fullAccess
        ? undefined
        : {
            ...(opts.runner
              ? undefined
              : {
                  _orgTest: {
                    deliver: (to: string, subject: string, body: string) =>
                      opts.deliver(role.id, to, subject, body),
                    callTool: (name: string, input: Record<string, unknown>) =>
                      policy.decide(name, input),
                  },
                }),
            ...(fullAccess ? { includeToolUseEvents: true } : {}),
          },
    signal: abort.signal,
    tokenBudget: () => sessionTokenBudget(policy, mailbox), // #550
    usdBudget: () => sessionUsdBudget(policy, mailbox),
    interruptGraceMs: INTERRUPT_GRACE_MS,
    // VercelAgentRunner-only fields — ignored by other runners. The provider
    // is the resolved one: the role's own block, or its named provider.
    vendor: role.provider?.vendor,
    providerConfig: prov.cfg ?? role.provider,
    ...(role.builtin_tools === true ? { builtinTools: true } : {}),
    ...(role.adapter_config?.context_window
      ? { contextWindow: role.adapter_config.context_window }
      : {}),
    ...(role.adapter_config?.command ? { acpCommand: role.adapter_config.command } : {}),
    ...(runner instanceof AcpAgentRunner ? { acpBus: opts.bus, acpRoleId: role.id } : {}),
    ...(opts.def?.run_config?.bash_timeout_ms
      ? { bashTimeoutMs: opts.def.run_config.bash_timeout_ms }
      : {}),
    ...(fullAccess ? { access: 'full' as const } : {}),
    ...(fullAccess && role.policy?.settings?.length
      ? { settingSources: role.policy.settings }
      : {}),
  } as any;
}

// A silent session is its own failure mode, and until now an unnameable
// one: nine consecutive cycles of a scheduled org opened all seven streams
// and yielded NOTHING - no assistant message, no result, no error, and no
// stream end. The only symptom was the idle watchdog reporting the boss
// "appears hung" twenty minutes later, which described neither the scope
// (every role) nor the cause.
//
// Naming it used to be all this did: log an audit event at 4 minutes and
// then keep waiting on the same stuck `for await`, so recovery still
// depended on the org-wide idle watchdog (10m nudge + 10m stop = 20m of
// dead time per cycle - and it kills the WHOLE run, not just the stuck
// session). Only the FIRST pull from the stream is raced against the
// timeout: once any message has arrived the session is demonstrably
// alive, so a slow-but-working tool call is never mistaken for a stall.
// On silence, abandon this attempt (best-effort iterator.return() to
// signal the SDK) and throw - the caller's crash-retry-with-backoff loop
// (daemon.ts's `runtime.done`) already knows how to retry a failed
// session with a fresh query() call and, for the boss, escalate to a
// whole-org restart if it keeps failing. That gives the SDK several
// fresh attempts within a single cycle instead of one silent attempt
// followed by twenty minutes of nothing.
export async function openSessionStream(
  opts: SessionOpts,
  stream: AsyncIterable<AgentMessage>,
  abort: AbortController,
): Promise<AsyncGenerator<AgentMessage>> {
  const { org, role, bus } = opts;
  const openedAt = Date.now();
  const iterator = stream[Symbol.asyncIterator]();
  const SILENT = Symbol('silent');
  let silentTimer: AwakeTimer | undefined;
  const silentMs = opts.silentSessionMs ?? SILENT_SESSION_MS;
  const leading: AgentMessage[] = [];
  let firstPull: IteratorResult<AgentMessage> | typeof SILENT;
  const timeout = new Promise<typeof SILENT>((resolve) => {
    silentTimer = awakeTimeout(() => resolve(SILENT), silentMs);
    silentTimer.unref();
  });
  try {
    while (true) {
      firstPull = await Promise.race([iterator.next(), timeout]);
      if (firstPull === SILENT || firstPull.done || firstPull.value.type !== 'command_lifecycle') {
        break;
      }
      leading.push(firstPull.value);
    }
  } finally {
    silentTimer?.clear(); // also when the pull fails
  }
  if (firstPull === SILENT) {
    bus.emit({
      type: 'audit',
      from: role.id,
      reason: 'session-silent',
      msg: `SDK stream open ${Math.round((Date.now() - openedAt) / 1000)}s with zero messages - aborting this attempt and retrying. Set MONOMIND_DEBUG=1 to log raw message types.`,
    });
    // Kill the runner's subprocess FIRST: iterator.return() below cannot
    // reach a runner blocked in its stdout loop, and the retry would
    // otherwise spawn a second CLI next to the still-running first one.
    abort.abort();
    try {
      await Promise.race([
        iterator.return?.(undefined) ?? Promise.resolve(),
        new Promise<void>((r) => {
          const t = setTimeout(() => r(), 2_000);
          (t as { unref?: () => void }).unref?.();
        }),
      ]);
    } catch {
      /* best-effort */
    }
    throw new Error(
      `org "${org}" role "${role.id}": SDK stream silent for ${Math.round(silentMs / 1000)}s with zero messages`,
    );
  }
  const first: IteratorResult<AgentMessage> = firstPull;

  // Replay any leading command_lifecycle events and the first real message, then drain normally.
  async function* rest(): AsyncGenerator<AgentMessage> {
    for (const m of leading) yield m;
    if (!first.done) yield first.value;
    while (true) {
      const r = await iterator.next();
      if (r.done) return;
      yield r.value;
    }
  }
  return rest();
}
