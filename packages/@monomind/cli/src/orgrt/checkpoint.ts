// packages/@monomind/cli/src/orgrt/checkpoint.ts
// Semantic checkpoint state management for org runtime - Pattern 3 implementation

import { createHash } from 'node:crypto';
import type { SessionTotalsSnapshot } from './cumulative-meter.js';
import type { AgentRuntime, RunningOrg } from './daemon.js';
import { isRecoverableCloseReason, type QueuedOrigin } from './mailbox.js';
import { stripTaskAssignments } from './org-start-kickoff.js';
import type { TokenUsage } from './policy.js';
import { isTerminalStatus, type OrgTask } from './task-dag.js';

/** Checkpoint state for a single agent role */
export interface RoleCheckpoint {
  /** Message queue content (actual messages, not just count) */
  mailboxQueue: string[];
  /** Whether the mailbox was closed */
  mailboxClosed: boolean;
  /** Why it was closed, if given a reason (e.g. 'token-budget') — see
   *  isRecoverableCloseReason in mailbox.ts; resume checks this before
   *  re-closing the restored mailbox. */
  mailboxCloseReason?: string;
  /** Total BILLABLE token usage from the policy engine (ADR-O001 D1: input +
   *  output + cache reads + cache writes). Pre-ADR checkpoints hold the old
   *  input+output-only number here; `tokenUsage` tells the two apart. */
  tokensUsed: number;
  /** ADR-O001 D1: the four quantities, separately. Absent in checkpoints
   *  written before this existed — resume falls back to `tokensUsed` on its
   *  original (uncached) basis, so an old file still resumes. */
  tokenUsage?: TokenUsage;
  /** Cost tracking; null = no reported cost (unknown, rev 28). */
  costUsd: number | null;
  /** Last message ID for threading */
  lastMessageId?: string;
  /** #327: turns the role has finished this run, so a resumed role's
   *  `_meta.trace.turn` continues instead of starting over at 1. */
  turns?: number;
  /** Session ID for SDK resume */
  sessionId?: string;
  /** #863: what the usage above holds of each session's running totals, so a
   *  resumed session is not counted again. Absent in older checkpoints. */
  sessionTotals?: SessionTotalsSnapshot;
  /** Agent status. 'stopped' marks a role whose session was still live when
   *  the org stopped (the stop checkpoint is captured before sessions drain);
   *  resume brings it back as 'running' — see restoredRoleStatus. */
  status: 'running' | 'ended' | 'crashed' | 'stopped';
  /** Error message if crashed */
  error?: string;
  /** Terminal scrollback — last N lines of agent output. */
  scrollback?: string[];
  /** Role-slot generation this checkpoint was captured at (0 = never replaced). */
  generation: number;
  /** Accepted org_respawn_role attempts for this role so far this run. */
  respawnCount: number;
  /** Accepted org_compact_role / org_clear_role calls so far this run (absent = 0). */
  resetCount?: number;
  /** Currently-applied overrides on top of the org definition's role config —
   *  omitted fields mean "keep the org-definition value", not "unset it". */
  effectiveRoleOverrides: { runtime?: string; model?: string; providerName?: string };
  /** Messages that arrived while the role was mid-replacement, not yet
   *  delivered into a live mailbox. */
  queuedDuringSwap: string[];
  /** Usage retired from a previous (replaced) incarnation of this role —
   *  kept separate from the live PolicyEngine's usage so org-wide budget
   *  enforcement can sum both without double-counting or resetting spend. */
  retiredUsage: { tokens: number; costUsd: number };
  /** ADR-O001 D7: the loadout this role's session was built with, so a
   *  resumed session is rebuilt with the same system prompt. Absent when the
   *  role had none (and in checkpoints written before D7). */
  loadout?: string;
}

/** Full checkpoint state for an org */
export interface OrgCheckpoint {
  /** R6: schema version — bumped on any breaking shape change so a future
   *  consumer can detect an old-shape checkpoint instead of failing the
   *  checksum and silently returning null. */
  version: number;
  status: 'running' | 'stopped' | 'crashed';
  run: string;
  /** Run-level task override (`--task`), persisted so `--resume` keeps it. */
  runTask?: string;
  pid: number;
  updated: string;
  /** Per-role checkpoint state */
  roleState: Record<string, RoleCheckpoint>;
  /** Roles not yet spawned (lazy spawn) */
  pendingRoles: string[];
  /** TaskDag snapshot (TaskDag.toJSON()), so resume can rehydrate it via
   *  TaskDag.fromJSON() instead of discarding all task state. */
  tasks?: OrgTask[];
  /** Checksum for state validation */
  checksum: string;
}

/** The live status a resumed role starts with: a role recorded as 'stopped'
 *  was running when the org stopped, so resume makes it running again. */
export function restoredRoleStatus(
  rc: Pick<RoleCheckpoint, 'status'> | undefined,
): 'running' | 'ended' | 'crashed' {
  return !rc || rc.status === 'stopped' ? 'running' : rc.status;
}

/** Current checkpoint format version. Bump on breaking shape changes.
 *  v2 (this bump): added generation, respawnCount, effectiveRoleOverrides,
 *  queuedDuringSwap, retiredUsage per RoleCheckpoint for mid-run role
 *  replacement — see migrateCheckpoint() for the v1→v2 upgrade path. */
export const CHECKPOINT_VERSION = 2;

/** Checkpoint TTL config */
export const CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours default

/** Diff the slot's effective role against the org definition's original role
 *  for the same id, producing exactly the override triple org_respawn_role
 *  could have applied — this is what gets persisted and restored on resume,
 *  since the org definition itself is not rewritten by a replacement. */
function diffRoleOverrides(
  original:
    | { runtime?: string; adapter_config?: { model?: string; provider?: string } }
    | undefined,
  effective: { runtime?: string; adapter_config?: { model?: string; provider?: string } },
): { runtime?: string; model?: string; providerName?: string } {
  const out: { runtime?: string; model?: string; providerName?: string } = {};
  if (effective.runtime !== original?.runtime && effective.runtime) out.runtime = effective.runtime;
  if (
    effective.adapter_config?.model !== original?.adapter_config?.model &&
    effective.adapter_config?.model
  )
    out.model = effective.adapter_config.model;
  if (
    effective.adapter_config?.provider !== original?.adapter_config?.provider &&
    effective.adapter_config?.provider
  )
    out.providerName = effective.adapter_config.provider;
  return out;
}

/**
 * Extract full checkpoint state from a RunningOrg
 * Called by persistState() to capture complete state for resume
 */
export function captureCheckpoint(
  org: RunningOrg,
  status: 'running' | 'stopped' | 'crashed' = 'running',
): OrgCheckpoint {
  const roleState: Record<string, RoleCheckpoint> = {};
  const pendingRoles: string[] = [];
  const terminalTasks = new Set(
    (org.taskDag?.all() ?? []).filter((t) => isTerminalStatus(t.status)).map((t) => t.id),
  );

  // Capture state for each running agent
  for (const [roleId, runtime] of org.agents) {
    const slot = org.roleSlots?.get(roleId);
    let mailboxQueue = runtime.mailbox.serialize().queue;
    // A task closed during a stop drain must not be delivered again on resume.
    if (runtime.mailbox.isStopDraining) {
      mailboxQueue = mailboxQueue
        .map((text) => stripTaskAssignments(text, terminalTasks))
        .filter((text): text is string => text !== null);
    }
    roleState[roleId] = {
      mailboxQueue,
      mailboxClosed: runtime.mailbox.isClosed,
      mailboxCloseReason: runtime.mailbox.closeReason,
      tokensUsed: runtime.policy.usage,
      tokenUsage: runtime.policy.tokenUsage,
      costUsd: runtime.metrics.costUsd,
      lastMessageId: runtime.lastMessageId,
      ...(org.turns?.get(roleId) ? { turns: org.turns.get(roleId) } : {}),
      sessionId: runtime.sessionId, // P2-13: populated by session layer via onSessionId callback
      sessionTotals: org.sessionTotals?.get(roleId)?.snapshot() ?? { cost: {}, tokens: {} },
      status:
        (status === 'stopped' && runtime.status === 'running') ||
        (runtime.status === 'ended' && runtime.mailbox.isDraining)
          ? 'stopped'
          : runtime.status,
      error: runtime.error,
      scrollback: runtime.scrollback?.snapshot(),
      generation: slot?.generation ?? 0,
      respawnCount: slot?.respawnCount ?? 0,
      ...(slot?.resetCount ? { resetCount: slot.resetCount } : {}),
      effectiveRoleOverrides: slot
        ? diffRoleOverrides(
            org.def.roles.find((r) => r.id === roleId),
            slot.effectiveRole,
          )
        : {},
      queuedDuringSwap: slot?.queuedDuringSwap ?? [],
      retiredUsage: slot?.retiredUsage ?? { tokens: 0, costUsd: 0 },
      ...(runtime.loadout ? { loadout: runtime.loadout } : {}),
    };
  }

  // Capture pending roles (lazy spawn list)
  for (const roleId of org.pendingRoles?.keys() ?? []) {
    pendingRoles.push(roleId);
  }

  // Build checkpoint without checksum first
  const partial: Omit<OrgCheckpoint, 'checksum'> = {
    version: CHECKPOINT_VERSION,
    status,
    run: org.run,
    ...(org.runTask ? { runTask: org.runTask } : {}),
    pid: process.pid,
    updated: new Date().toISOString(),
    roleState,
    pendingRoles,
    tasks: org.taskDag?.toJSON(),
  };

  // Deep-copy via JSON round-trip so no live object reference (e.g. TaskDag
  // rows) can mutate after checksumming, and the checksum matches the exact
  // JSON-serialized payload written to disk.
  const snapshot = JSON.parse(JSON.stringify(partial)) as Omit<OrgCheckpoint, 'checksum'>;
  const checksum = generateChecksum(snapshot);

  return { ...snapshot, checksum };
}

/**
 * Validate checkpoint integrity using checksum
 * Returns true if checksum matches AND the schema version is current.
 *
 * R6: a version field was added so future shape changes can be detected
 * explicitly. Old checkpoints (no version field) fail with a clear cause
 * instead of the silent checksum-mismatch → null return that masked the
 * real reason resume was impossible.
 */
export function validateCheckpoint(checkpoint: OrgCheckpoint): boolean {
  if (checkpoint.version !== CHECKPOINT_VERSION) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG) {
      console.error(
        `[checkpoint] version mismatch: file has ${checkpoint.version ?? 'none'}, current is ${CHECKPOINT_VERSION}`,
      );
    }
    return false;
  }
  const { checksum, ...state } = checkpoint;
  const recomputed = generateChecksum(state);
  return checksum === recomputed;
}

/**
 * Check if checkpoint has expired based on TTL
 * Returns true if checkpoint is stale and should not be used
 */
export function isCheckpointExpired(
  checkpoint: OrgCheckpoint,
  ttlMs: number = CHECKPOINT_TTL_MS,
): boolean {
  const updated = new Date(checkpoint.updated).getTime();
  const now = Date.now();
  return now - updated > ttlMs;
}

/** Verify a checkpoint's checksum against its OWN stored version/shape,
 *  without gating on CHECKPOINT_VERSION. generateChecksum is schema-agnostic
 *  (it hashes whatever object shape it's given), so this correctly validates
 *  an old-shape checkpoint on its own terms before any migration touches it. */
function verifyStoredChecksum(checkpoint: OrgCheckpoint): boolean {
  const { checksum, ...state } = checkpoint;
  return checksum === generateChecksum(state);
}

/** Migrate a checkpoint from a known older schema version to
 *  CHECKPOINT_VERSION. Returns the checkpoint unchanged if already current,
 *  or null if its own integrity check fails or its version is neither
 *  current nor a version this build knows how to migrate from — callers
 *  must treat null the same as "no usable checkpoint" (see resumeOrg /
 *  daemon.ts's resume path, which call this before validateCheckpoint).
 *
 *  v1→v2: old per-role state never went through a replacement, so the only
 *  correct defaults are generation 0, zero respawns, no config overrides
 *  (the org definition's own role config still applies), no swap-queued
 *  messages, and zero retired usage. */
export function migrateCheckpoint(checkpoint: OrgCheckpoint): OrgCheckpoint | null {
  if (checkpoint.version === CHECKPOINT_VERSION) return checkpoint;
  if (checkpoint.version !== 1) return null;
  if (!verifyStoredChecksum(checkpoint)) return null;
  const roleState: Record<string, RoleCheckpoint> = {};
  for (const [roleId, old] of Object.entries(checkpoint.roleState)) {
    roleState[roleId] = {
      ...old,
      generation: 0,
      respawnCount: 0,
      effectiveRoleOverrides: {},
      queuedDuringSwap: [],
      retiredUsage: { tokens: 0, costUsd: 0 },
    };
  }
  const { checksum: _oldChecksum, ...rest } = checkpoint;
  const migrated: Omit<OrgCheckpoint, 'checksum'> = {
    ...rest,
    version: CHECKPOINT_VERSION,
    roleState,
  };
  return { ...migrated, checksum: generateChecksum(migrated) };
}

/**
 * Generate checksum over checkpoint state.
 *
 * Uses a stable recursive stringify so semantically-equal checkpoints
 * (same keys + values, regardless of insertion order) hash identically.
 * Hashed with SHA-256 (truncated to 16 hex chars = 64 bits — plenty for
 * tamper detection across realistic checkpoint counts).
 *
 * T3 (and a real latent bug): the previous implementation called
 * `JSON.stringify(state, Object.keys(state).sort())`. Passing an array
 * as the second argument makes it a *whitelist* — but JSON.stringify
 * applies that whitelist at every level, not just the top. Since nested
 * keys like `tokensUsed` / `mailboxQueue` aren't in the top-level keys
 * list, they were silently stripped from the canonical form. Result: the
 * checksum was identical for any two checkpoints sharing the same
 * top-level shape, regardless of roleState values — validateCheckpoint
 * provided ZERO integrity guarantee.
 */
export function generateChecksum(state: Omit<OrgCheckpoint, 'checksum'>): string {
  const canonical = JSON.stringify(stableNormalize(state));
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** Recursively produce a canonical form: object keys sorted at every depth,
 *  arrays preserved in order, primitives passed through. */
function stableNormalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableNormalize);
  if (value && typeof value === 'object') {
    const sortedKeys = Object.keys(value as Record<string, unknown>).sort();
    const out: Record<string, unknown> = {};
    for (const k of sortedKeys) out[k] = stableNormalize((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

/**
 * Restore mailbox queue from checkpoint
 * Replays messages into the mailbox in order
 */
export function restoreMailboxQueue(
  runtime: AgentRuntime,
  queue: string[],
  origins?: Record<string, QueuedOrigin>,
): void {
  for (let i = 0; i < queue.length; i++) {
    const verifiedOrigin = origins?.[String(i)];
    runtime.mailbox.push(queue[i], verifiedOrigin ? { verifiedOrigin } : undefined);
  }
}

/**
 * Merge checkpoint state into running org
 * Used for resume operations to restore previous state
 *
 * NOT currently called from production code — daemon.ts's spawnRole builds
 * each role's mailbox inline (its own roleCheckpoint-driven restore logic,
 * duplicating the mailboxClosed/mailboxCloseReason handling below) rather
 * than calling this. Exercised today only by tests. If you change the
 * recoverable-close handling here, change it in daemon.ts's spawnRole too —
 * see isRecoverableCloseReason's doc comment in mailbox.ts.
 */
export function mergeCheckpoint(
  org: RunningOrg,
  checkpoint: OrgCheckpoint,
  restoreMailboxes: boolean = true,
  restorePolicy: boolean = true,
): void {
  // Restore each role's state from checkpoint
  for (const [roleId, roleState] of Object.entries(checkpoint.roleState)) {
    const runtime = org.agents.get(roleId);
    if (!runtime) continue; // Role no longer exists in org definition

    // Restore mailbox queue
    if (restoreMailboxes && roleState.mailboxQueue.length > 0) {
      restoreMailboxQueue(runtime, roleState.mailboxQueue);
    }

    // Restore mailbox closed state — EXCEPT for a recoverable close
    // (budget exhaustion): re-closing it here would mean the idle
    // watchdog's "raise the budget and resume from checkpoint" remedy
    // silently does nothing, since nothing in this codebase ever reopens a
    // closed mailbox otherwise. Leave it open so the resumed session can
    // actually receive its next message.
    if (
      roleState.mailboxClosed &&
      !runtime.mailbox.isClosed &&
      !isRecoverableCloseReason(roleState.mailboxCloseReason)
    ) {
      runtime.mailbox.close(roleState.mailboxCloseReason);
    }

    // Restore policy usage counters. A checkpoint carrying the ADR-O001
    // breakdown restores all four quantities exactly; one without it (written
    // before the breakdown existed) still resumes, with its scalar landing on
    // the uncached basis it was recorded on.
    if (restorePolicy) {
      if (roleState.tokenUsage) {
        runtime.policy.setTokenUsage(roleState.tokenUsage);
      } else if (roleState.tokensUsed > 0) {
        const diff = roleState.tokensUsed - runtime.policy.usage;
        if (diff > 0) {
          runtime.policy.addUsage(diff);
        }
      }
    }

    // Restore metadata
    runtime.metrics.costUsd = roleState.costUsd;
    runtime.lastMessageId = roleState.lastMessageId;
    runtime.status = restoredRoleStatus(roleState);
    if (roleState.error) runtime.error = roleState.error;
  }
}
