// packages/@monomind/cli/src/orgrt/role-incarnation.ts
// Extracted from daemon.ts — building one role incarnation and its supervised
// crash-retry loop.
import { existsSync } from 'node:fs';
import { type RoleCheckpoint, restoredRoleStatus, restoreMailboxQueue } from './checkpoint.js';
import { CONTEXT_LIMIT_RE, requeueOpenAssignmentAfterContextLimit } from './context-limit.js';
import type { OrgDaemon } from './daemon.js';
import type { AgentRuntime, RunningOrg } from './daemon-types.js';
import { ScrollbackBuffer } from './daemon-types.js';
import { hostPreflight } from './documents/preflight.js';
import { sectionRoleCap } from './documents/section-budget-wire.js';
import { effectiveRolePolicy } from './effective-role-policy.js';
import { fileToolRoots } from './file-roots.js';
import { isOrgFatalError } from './kimicode-runner-parse.js';
import { resolveLoadout, sessionLoadoutFor } from './loadouts.js';
import { isRecoverableCloseReason, Mailbox } from './mailbox.js';
import { PolicyEngine } from './policy.js';
import { buildRoleSessionOpts } from './role-session-opts.js';
import { computeReplacementBudget } from './role-slot.js';
import { runAgentSession } from './session.js';
import { errorAbortedAtCatch } from './session-run.js';
import { effectiveToolProviders } from './skill-library.js';
import { TaskProcesses } from './task-cancel.js';
import { roleProviderPrefixes } from './tool-providers.js';
import type { OrgRole } from './types.js';
import { workerCrashNotice } from './worker-crash-notice.js';
import { allocateRoleWorktree, formatWorktreeNotices } from './worktree-preserve.js';
import { WriterPolicyEngine } from './writer-engine.js';

/** Build one role incarnation: mailbox, policy, AgentRuntime, sessionOpts,
 *  and the supervised crash-retry loop. Used by BOTH the startup lazy-spawn
 *  path (generation 0, via the `spawnRole` closure inside startOrgInner)
 *  and respawnRole() (generation N+1). Does not touch running.agents or
 *  running.roleSlots — callers publish the result themselves. */
export function spawnRoleIncarnation(
  daemon: OrgDaemon,
  name: string,
  running: RunningOrg,
  role: OrgRole,
  generation: number,
  opts: {
    roleCheckpoint?: RoleCheckpoint;
    abort?: AbortController;
    budgetTokensOverride?: number;
  } = {},
): { runtime: AgentRuntime; abort: AbortController } {
  const { roleCheckpoint } = opts;
  const abort = opts.abort ?? new AbortController();
  const { def, bus } = running;
  const cwd = running.workdir!;
  const ws = daemon.workspaceSetting(def);
  const perRoleBudget = opts.budgetTokensOverride ?? computeReplacementBudget(def, role.id);
  let roleCwd = cwd;
  const existingSlot = running.roleSlots.get(role.id);
  if (ws === 'worktree-per-role' && role.id !== running.bossRoleId) {
    const existingWt = existingSlot?.runtime?.worktreePath;
    if (existingWt && existsSync(existingWt)) {
      // A replacement (generation > 0) reuses the SAME worktree path —
      // recreating it here would delete any uncommitted work the old
      // incarnation left behind (design constraint #5).
      roleCwd = existingWt;
    } else {
      try {
        const allocated = allocateRoleWorktree({
          repoRoot: daemon.root,
          orgName: name,
          runId: running.run,
          roleId: role.id,
          baseName: `worktree-${role.id}`,
        });
        roleCwd = allocated.path;
        if (allocated.previous) {
          const { refMsg, keptMsg } = formatWorktreeNotices(name, allocated.previous);
          if (refMsg) {
            console.warn(`[orgrt] ${refMsg}`);
            bus.emit({
              type: 'audit',
              from: role.id,
              reason: 'worktree-ref-saved',
              msg: refMsg,
              data: {
                roleId: role.id,
                savedRef: allocated.previous.savedRef,
                savedRefs: allocated.previous.savedRefs,
              },
            });
          }
          if (keptMsg) {
            console.warn(`[orgrt] ${keptMsg}`);
            bus.emit({
              type: 'audit',
              from: role.id,
              reason: 'worktree-kept',
              msg: keptMsg,
              data: {
                roleId: role.id,
                path: allocated.previous.path,
                newPath: allocated.path,
                reason: allocated.previous.reason,
              },
            });
          }
        }
      } catch {
        /* fallback to shared cwd if git worktree fails */
      }
    }
  }
  const mailbox = new Mailbox();
  if (roleCheckpoint?.mailboxQueue?.length) {
    restoreMailboxQueue({ mailbox } as any, roleCheckpoint.mailboxQueue);
  }
  // A recoverable close (budget exhaustion) is left open on resume — see
  // isRecoverableCloseReason's doc comment. Re-closing it here would
  // make the idle watchdog's "raise the budget and resume" remedy a
  // no-op, since nothing in this codebase ever reopens a closed mailbox.
  if (
    roleCheckpoint?.mailboxClosed &&
    !isRecoverableCloseReason(roleCheckpoint.mailboxCloseReason)
  ) {
    mailbox.close(roleCheckpoint.mailboxCloseReason);
  }
  const sectionCap = sectionRoleCap(def, role.id); // P4.5: the one resolver, only with section budgets
  // Spec 6.12: the policy the engine and the sandbox layer share (effective-role-policy.ts); it is
  // `role.policy` itself unless the org has a single writer.
  const rolePolicy = effectiveRolePolicy(def, role, { orgRoot: daemon.root, workdir: roleCwd });
  const engineArgs = [
    role.id,
    {
      maxTokens: role.budget_tokens ?? perRoleBudget,
      // ADR-O001 D1: which basis that ceiling is enforced on. Defaults to
      // the historical uncached basis so the honest (cache-aware) meter
      // introduced alongside it cannot exhaust an existing budget_tokens —
      // including the schema's 1M default — roughly 100x early.
      maxTokensBasis: def.run_config.budget_tokens_basis ?? 'uncached',
      maxUsd: role.budget_usd,
      ...(rolePolicy ?? {}),
      ...(sectionCap !== undefined ? { maxUsd: sectionCap } : {}),
    },
    bus,
    roleCwd,
    // #303: the file tools (Read/Write/Edit/Glob/Grep) get the same extra
    // roots the Bash sandbox already treats as writable (role-sandbox.ts) —
    // $TMPDIR, the org root, and any policy.sandbox.allowWrite entries.
    // $HOME is deliberately excluded; see file-roots.ts.
    fileToolRoots({ cwd: roleCwd, orgRoot: daemon.root }, rolePolicy?.sandbox),
    daemon.root,
  ] as const;
  const policy =
    rolePolicy === role.policy
      ? new PolicyEngine(...engineArgs)
      : new WriterPolicyEngine(...engineArgs, def);
  // A run with a deadline caps every Bash call to a fraction of the time left.
  // Without a known start there is no deadline (never one that slides with every call); the start paths set it.
  if (def.run_config.deadline_seconds && running.startedAtMs !== undefined)
    policy.setRunDeadline(
      running.startedAtMs + def.run_config.deadline_seconds * 1000,
      def.run_config.bash_timeout_ms,
    );
  policy.setToolContext({
    providerPrefixes: () =>
      roleProviderPrefixes({ tool_providers: effectiveToolProviders(role, daemon.root) }),
    trace: () => daemon.roleTrace(name, role.id),
  });
  // ADR-O001 D1: prefer the persisted four-quantity breakdown; a checkpoint
  // written before it existed still resumes via the scalar, on the uncached
  // basis it was recorded on.
  if (roleCheckpoint?.tokenUsage) {
    policy.setTokenUsage(roleCheckpoint.tokenUsage);
  } else if (roleCheckpoint?.tokensUsed) {
    policy.setUsage(roleCheckpoint.tokensUsed);
  }
  // ORG-7: restore accumulated USD spend across resume so a stop/resume
  // cycle can't reset a role's USD budget back to zero.
  if (roleCheckpoint?.costUsd) {
    policy.setUsageUsd(roleCheckpoint.costUsd);
  }
  // ADR-O001 D7: the loadout this incarnation's session is built with, fixed
  // for its life. A checkpointed role keeps what it had (its SDK session was
  // built with it); a replacement keeps its predecessor's; a new role takes
  // the loadout of the first ready task it is being spawned for.
  const loadoutName = roleCheckpoint
    ? roleCheckpoint.loadout
    : (existingSlot?.runtime?.loadout ?? sessionLoadoutFor(running.taskDag, role.id));
  let loadout: ReturnType<typeof resolveLoadout> | undefined;
  if (loadoutName) {
    try {
      loadout = resolveLoadout(def, loadoutName, daemon.root);
    } catch (err) {
      // Validated at start, so only a config hot-reload or a deleted
      // instructions_file lands here. Spawn without it, loudly: a role that
      // fails to spawn would strand its task, which is worse.
      bus.emit({
        type: 'audit',
        from: role.id,
        reason: 'loadout-unresolvable',
        msg: `role "${role.id}" spawned without loadout "${loadoutName}": ${err instanceof Error ? err.message : err}`,
        data: { loadout: loadoutName },
      });
    }
  }
  const runtime: AgentRuntime = {
    mailbox,
    policy,
    status: restoredRoleStatus(roleCheckpoint),
    done: Promise.resolve(),
    metrics: { tokens: roleCheckpoint?.tokensUsed ?? 0, costUsd: roleCheckpoint?.costUsd ?? null },
    lastMessageId: roleCheckpoint?.lastMessageId,
    error: roleCheckpoint?.error,
    sessionId: roleCheckpoint?.sessionId,
    worktreePath: roleCwd !== cwd ? roleCwd : undefined,
    scrollback: new ScrollbackBuffer(),
    ...(loadout ? { loadout: loadout.name } : {}),
    taskProcesses: new TaskProcesses(),
  };
  if (roleCheckpoint?.scrollback?.length) {
    for (const line of roleCheckpoint.scrollback) runtime.scrollback.push(line);
  }
  if (roleCheckpoint?.turns && !running.turns?.has(role.id)) {
    (running.turns ??= new Map()).set(role.id, roleCheckpoint.turns);
  }
  const sessionOpts = buildRoleSessionOpts(
    daemon,
    name,
    running,
    role,
    roleCwd,
    runtime,
    abort,
    loadout,
    policy,
    mailbox,
    roleCheckpoint,
  );
  // Supervised session: transient crashes (provider blips, network) restart
  // with backoff; a crash with the mailbox already closed, or one that
  // exhausts the retry budget, is terminal. runAgentSession already emits a
  // 'status' event for the raw error; the terminal 'audit' event is for
  // dashboards/alerts that filter on actionable failures (not routine
  // status chatter) so a dead agent surfaces instead of a run that
  // silently never progresses.
  const BACKOFFS_MS = daemon.opts.crashBackoffsMs ?? [1000, 5000, 15000];
  const myGeneration = generation;
  const isStaleGeneration = (): boolean =>
    (running.roleSlots.get(role.id)?.generation ?? 0) !== myGeneration;
  let completedTurns = 0;
  let consecutiveContextOverflows = 0;
  (sessionOpts as { onTurnSuccess?: () => void }).onTurnSuccess = () => {
    completedTurns++;
  };
  if (!mailbox.isClosed && runtime.status !== 'crashed') {
    runtime.done = (async () => {
      for (let attempt = 0; ; attempt++) {
        const turnsBefore = completedTurns;
        try {
          await runAgentSession(sessionOpts);
          runtime.status = 'ended';
          return;
        } catch (err) {
          // A deliberate respawn bumps generation and aborts this incarnation;
          // recognize supersession first so we never retry or notify the boss.
          if (isStaleGeneration()) return;
          mailbox.detach();
          const reclaimedCount = mailbox.reclaimInFlight();
          let message = err instanceof Error ? err.message : String(err);
          const isTurnLimit = /Reached maximum number of turns|error_max_turns/i.test(message);
          // Bounded like every other recovery: attempt counts every pass
          // through this loop, so a role that keeps surfacing max-turns
          // errors here (session.ts already swallows the normal ones)
          // falls through to crash handling instead of looping forever.
          if (isTurnLimit && !mailbox.isClosed && attempt < BACKOFFS_MS.length) {
            sessionOpts.resumeSessionId = undefined;
            mailbox.push(
              `${Mailbox.CONTINUE_PREFIX} You reached the turn limit on your task. Continue your in-progress work from where you left off; if finished, end your turn.`,
            );
            bus.emit({
              type: 'status',
              from: role.id,
              reason: 'turn-limit-recover',
              msg: `agent "${role.id}" hit turn limit error — continuing with fresh session`,
            });
            continue;
          }
          // Exit 143 = SIGTERM. If the mailbox is already closed, we
          // sent the signal ourselves during stop — not a crash.
          const killedByStop = mailbox.isClosed && /exit(?:ed)? with code 143/.test(message);
          // Fatal errors (provider auth/quota/billing — tagged with
          // err.fatal by the runner) skip per-role retries; only certain,
          // lasting login/config failures stop the whole org without restart.
          const orgFatal = role.id === running.bossRoleId && isOrgFatalError(err, message);
          const fatal = (err as { fatal?: boolean } | null)?.fatal === true || orgFatal;
          // #251: the org's own stop/complete (finishStop) removes this run
          // from this.orgs, closes every mailbox and aborts every session.
          // Decide from the abort state captured when session-run caught the
          // error (not message text, and not post-cleanup abort state so a real
          // crash just before stopOrg stays a crash).
          const abortedAtError = errorAbortedAtCatch(err) ?? abort.signal.aborted;
          const abortedByStop =
            mailbox.isClosed && daemon.orgs.get(name) !== running && abortedAtError && !fatal;
          const crash = (): void => {
            if (killedByStop) {
              runtime.status = 'ended';
              bus.emit({
                type: 'status',
                from: role.id,
                msg: `agent "${role.id}" terminated by stop (was still working when drain window expired)`,
                reason: 'terminated-by-stop',
              });
              return;
            }
            if (abortedByStop) {
              runtime.status = 'ended';
              // #304: `message` here is always an abort string (see abortedByStop
              // above) — either "Operation aborted" or the SDK's "Claude Code
              // process aborted by user". Echoing it made a planned stop read as
              // a human interruption, and made roles of the same run read
              // differently. Report WHY the org stopped instead; the raw string
              // stays in `data` for debugging.
              const why = running.closedBy === 'org-complete' ? 'org_complete' : 'stop requested';
              bus.emit({
                type: 'status',
                from: role.id,
                msg: `agent "${role.id}" stopped with the org (${why})`,
                reason: 'agent-stopped',
                data: { agentId: role.id, error: message },
              });
              return;
            }
            runtime.status = 'crashed';
            runtime.error = message;
            // Close the mailbox so deliver()/receiveRemote() report a real
            // error instead of pushing into a queue no session will read
            // (and returning a false "delivered" receipt to the sender).
            mailbox.close();
            const isContextLimit = CONTEXT_LIMIT_RE.test(message);
            bus.emit({
              type: 'audit',
              from: role.id,
              msg: `agent "${role.id}" crashed: ${message}`,
              reason: isContextLimit ? 'agent-context-limit' : 'agent-session-crash',
              data: {
                agentId: role.id,
                error: message,
                restarts: attempt,
                contextLimit: isContextLimit,
              },
            });
            if (role.id !== running.bossRoleId) {
              // #2/#3: a worker is gone for the rest of this run. Without this
              // notice the coordinator keeps messaging a corpse (observed: four
              // unanswered org_send calls to a developer that had crashed on a
              // context-window limit). Tell the boss to reassign — and if the
              // crash was a context overflow, tell it to chunk smaller, since
              // re-dispatching the same task verbatim fails the same way.
              const bossRt = running.agents.get(running.bossRoleId);
              if (bossRt && !bossRt.mailbox.isClosed) {
                const guidance = isContextLimit
                  ? ' This was a context-window overflow — re-dispatching the same task verbatim will fail identically. Break the work into smaller pieces (one file or section at a time) and do not paste large file contents in a single message.'
                  : '';
                bossRt.mailbox.push(workerCrashNotice(role, message, guidance));
                bus.emit({
                  type: 'audit',
                  from: running.bossRoleId,
                  reason: 'worker-crashed',
                  msg: `worker "${role.id}" crashed (contextLimit=${isContextLimit}); coordinator notified to reassign`,
                });
              }
            } else {
              // #4: the coordinator itself died. Don't go silent and wait for a
              // human — attempt a bounded whole-org restart with fresh sessions
              // (which also sheds whatever bloated context caused the crash).
              const noOrgRestart =
                (err as { noOrgRestart?: boolean } | null)?.noOrgRestart === true;
              const breakerTrip =
                (err as { closedBy?: string } | null)?.closedBy === 'boss-circuit-breaker';
              daemon.scheduleBossRestart(
                name,
                noOrgRestart
                  ? { closedBy: 'boss-refused' }
                  : breakerTrip
                    ? { closedBy: 'boss-circuit-breaker', error: message }
                    : orgFatal
                      ? { closedBy: 'boss-fatal', error: message }
                      : undefined,
              );
            }
          };
          // Fatal errors skip the backoff loop and go straight to terminal
          // crash handling instead of burning retries on a guaranteed failure.
          if (fatal) {
            bus.emit({
              type: 'status',
              from: role.id,
              reason: 'agent-fatal',
              msg: `agent "${role.id}" hit a fatal (non-retryable) error — not restarting`,
            });
            crash();
            return;
          }
          if (role.id === running.bossRoleId && running.bossRestartScheduled) {
            runtime.status = 'crashed';
            runtime.error = message;
            mailbox.close();
            return;
          }
          const isContextLimit =
            CONTEXT_LIMIT_RE.test(message) ||
            (err as { contextLimit?: boolean } | null)?.contextLimit === true;
          if (isContextLimit) {
            consecutiveContextOverflows =
              completedTurns > turnsBefore ? 1 : consecutiveContextOverflows + 1;
            if (consecutiveContextOverflows >= 2) {
              message = `context limit exceeded twice in a row without progress: ${message}`;
              crash();
              return;
            }
          } else if (completedTurns > turnsBefore) {
            consecutiveContextOverflows = 0;
          }
          if (mailbox.isClosed || (attempt >= BACKOFFS_MS.length && !isContextLimit)) {
            crash();
            return;
          }
          // GA row R6: a restart is a replacement; on a host that fails the sections
          // probes nothing is launched and the role's work stays held.
          const pf = hostPreflight(running.def);
          if (!pf.ok) {
            bus.emit({
              type: 'audit',
              from: role.id,
              reason: 'replacement-refused',
              msg: `agent "${role.id}" was not restarted: ${pf.refusals.join('; ')}`,
              data: { agentId: role.id },
            });
            crash();
            return;
          }
          const backoffMs = BACKOFFS_MS[Math.min(attempt, BACKOFFS_MS.length - 1)] ?? 0;
          bus.emit({
            type: 'status',
            from: role.id,
            reason: 'agent-restart',
            msg: `agent "${role.id}" crashed (${message}) — restarting in ${backoffMs}ms (attempt ${attempt + 1}/${BACKOFFS_MS.length})`,
          });
          await new Promise<void>((r) => {
            const t = setTimeout(r, backoffMs);
            (t as { unref?: () => void }).unref?.();
            // Org stop (finishStop) aborts every active slot's controller —
            // without racing it here, this wait wouldn't notice for up to
            // BACKOFFS_MS[attempt] (default up to 15s), well past finishStop's
            // own bounded drain window. That let this loop's crash() —
            // and the bus.emit() it triggers — fire AFTER finishStop had
            // already declared the org stopped and returned, capable of
            // recreating files in a run directory a caller was already
            // deleting.
            if (abort.signal.aborted) {
              clearTimeout(t);
              r();
              return;
            }
            abort.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                r();
              },
              { once: true },
            );
          });
          if (isStaleGeneration()) return; // superseded during the backoff wait
          if (mailbox.isClosed) {
            crash();
            return;
          } // org stopped during backoff — never recovered
          // #247: continue the crashed conversation (briefing, task context,
          // finished work) instead of starting cold — except after a context-
          // limit overflow, where resuming the oversized session fails again.
          if (isContextLimit) {
            if (runtime.sessionId) running.sessionLedger?.dropSessionId(role.id, runtime.sessionId);
            runtime.sessionId = undefined;
            sessionOpts.resumeSessionId = undefined;
            await requeueOpenAssignmentAfterContextLimit({
              daemon,
              running,
              roleId: role.id,
              mailbox,
              err,
              reclaimedCount,
            });
          } else {
            sessionOpts.resumeSessionId = runtime.sessionId;
          }
        }
      }
    })();
  }
  return { runtime, abort };
}
