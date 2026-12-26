// What an Org Runtime v2 org is doing, for the dashboard's Runtime pane,
// assembled from the runtime's own sources rather than the dashboard's
// derived files:
//   - the live daemon's /api/status (roles, task DAG) when the org runs —
//     read with the org's AGENT credential, which authorizes no decision;
//   - <org>/runtime.json (last run, checkpointed task DAG) when it doesn't;
//   - <org>/<run>/bus.jsonl (per-role usage incl. cache tokens, and the
//     evidence-gate / idle-watchdog audit trail);
//   - <org>/idle-watchdog.json (the idle clock and its hold deadline);
//   - <org>/history.jsonl (how each run actually ended);
//   - the org definition, resolved through cost_tiers like session.ts does.

import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { resolveRoleCostTier } from '../orgrt/cost-tier.js';
import { completionDisplay } from '../orgrt/documents/completion-accessor.js';
import { readIdleStatus } from '../orgrt/idle-deadline.js';
import { orgSignatureEnforced, verifyOrgDef } from '../orgrt/org-signature.js';
import { recordedPidLiveness } from '../orgrt/run-liveness.js';
import { OrgDefSchema } from '../orgrt/types.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { orgChecklist } from './org-config-patch.mjs';
import { hostingDaemon } from './org-hil.mjs';
import fs from './project-fs.mjs';
import { _readTailLines } from './server-fileutils.mjs';

const orgDir = (root, org) => path.join(monomindDir(root), 'orgs', org);

/** Reasons the Runtime pane lists: the completion-evidence gate, the idle
 *  watchdog, org_complete refusals and role failures. The runtime emits some
 *  as 'audit' events and some (budget exhaustion, agent-fatal, loadout
 *  mismatch) as 'status' events, so both types are read. */
export const RUNTIME_AUDIT_REASONS = new Set([
  'task-evidence-refused',
  'task-evidence-escalated',
  'org-complete-refused',
  'idle-nudge',
  'idle-stop',
  'no-progress',
  'hold-expired',
  'circuit-breaker-tripped',
  'budget-exhausted',
  'org-budget-exhausted',
  'agent-fatal',
  'worker-crashed',
  'session-result-error',
  'loadout-unresolvable',
  'loadout-mismatch',
  'agent-session-crash',
  'agent-context-limit',
  'boss-context-limit',
  'boss-restart',
  'boss-restart-exhausted',
  // Emitted as audit events (budget-closure.ts, org-reload.ts, role-respawn.ts)
  // or status events (org-stop.ts).
  'budget-warning',
  'org-budget-reopened',
  'role-budget-reopened',
  'hot-reload-refused',
  'role-respawn-failed',
  'org-stopped',
  'worktree-kept',
  'worktree-ref-saved',
  'worktree-kept-summary',
  'org-browsers-closed',
]);
const MAX_AUDIT = 60;

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/** Add a usage event's cost to a running total. A missing/null cost is
 *  unknown (the runtime reports none, rev 28): it adds nothing and a total
 *  that never saw a real cost stays null — shown as unknown, never $0. */
const costUnknown = (cost) =>
  cost === null || cost === undefined || cost === '' || !Number.isFinite(Number(cost));
const addCost = (total, cost) => (costUnknown(cost) ? total : (total ?? 0) + Number(cost));

const zeroUsage = () => ({
  tokens: 0,
  tokens_in: 0,
  tokens_out: 0,
  cache_read: 0,
  cache_creation: 0,
  cost_usd: null,
  // false once any usage event of the role reported no cost: cost_usd is then
  // a lower bound, not the spend.
  costComplete: true,
  turns: 0,
  // Tokens from usage events recorded before the four-way split (ADR-O001
  // D1). Their `tokens` counted input + output only — no cache — so they add
  // to the uncached figure and leave the billable one unknown.
  legacy_tokens: 0,
});

// A run's bus.jsonl reaches tens of MB; parse each version once. Keyed by file,
// so it used to gain an entry for every run of every org the dashboard ever
// showed; kept to the most recently read RUN_CACHE_MAX runs (#477).
const runCache = new Map();
export const RUN_CACHE_MAX = 64;
export const runCacheSize = () => runCache.size;

/** The lines of `file`, read in 1MB chunks so a bus of tens of MB is never one
 *  string. */
export function* fileLines(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    const dec = new StringDecoder('utf8');
    let tail = '';
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const parts = (tail + dec.write(buf.subarray(0, n))).split('\n');
      tail = parts.pop();
      yield* parts;
    }
    yield tail + dec.end();
  } finally {
    fs.closeSync(fd);
  }
}

/** Per-role usage, last activity and the runtime audit trail of one run. */
export function readRunDigest(root, org, run) {
  const file = path.join(orgDir(root, org), run, 'bus.jsonl');
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  const cached = runCache.get(file);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    runCache.delete(file); // re-insert: Map order is the LRU order
    runCache.set(file, cached);
    return cached.digest;
  }
  const usage = {};
  const lastActivity = {};
  const audit = [];
  let startedAt = null;
  for (const line of fileLines(file)) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (startedAt === null && typeof e.ts === 'number') startedAt = e.ts;
    if (e.from && typeof e.ts === 'number') lastActivity[e.from] = e.ts;
    if (e.type === 'usage' && e.from) {
      const u = (usage[e.from] ??= zeroUsage());
      const d = e.data ?? {};
      if (costUnknown(d.cost_usd)) u.costComplete = false;
      if (d.tokens_in === undefined) {
        u.legacy_tokens += Number(d.tokens) || 0;
        u.cost_usd = addCost(u.cost_usd, d.cost_usd);
        u.turns += 1;
        continue;
      }
      u.tokens += Number(d.tokens) || 0;
      u.tokens_in += Number(d.tokens_in) || 0;
      u.tokens_out += Number(d.tokens_out) || 0;
      u.cache_read += Number(d.cache_read) || 0;
      u.cache_creation += Number(d.cache_creation) || 0;
      u.cost_usd = addCost(u.cost_usd, d.cost_usd);
      u.turns += 1;
    } else if ((e.type === 'audit' || e.type === 'status') && RUNTIME_AUDIT_REASONS.has(e.reason)) {
      audit.push({
        ts: e.ts,
        reason: e.reason,
        from: e.from ?? null,
        msg: e.msg ?? '',
        data: e.data ?? null,
      });
      if (audit.length > MAX_AUDIT) audit.shift();
    }
  }
  const digest = { startedAt, usage, lastActivity, audit: audit.reverse() };
  runCache.delete(file);
  runCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, digest });
  if (runCache.size > RUN_CACHE_MAX) runCache.delete(runCache.keys().next().value);
  return digest;
}

/** The live daemon's status for `org`, or null when no daemon hosts it for
 *  `root` (a same-named org in another project is not this one). */
async function liveStatus(root, org) {
  const entry = hostingDaemon(root, org);
  if (!entry) return null;
  try {
    const res = await fetch(`${entry.url}/api/status`, {
      headers: entry.credential ? { 'x-monomind-cred': entry.credential } : {},
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return { unreachable: `daemon answered ${res.status}` };
    const snap = await res.json();
    return (
      (snap.orgs || []).find((o) => o.name === org) ?? {
        unreachable: 'daemon does not list this org',
      }
    );
  } catch (err) {
    return { unreachable: err.message };
  }
}

/** Last `n` history.jsonl entries, newest first, trimmed to what a run
 *  outcome needs (`closedBy` before `outcome` — see reporting.ts). */
export function readRecentHistory(root, org, n = 10) {
  let lines;
  try {
    lines = _readTailLines(path.join(orgDir(root, org), 'history.jsonl'));
  } catch {
    return [];
  }
  const out = [];
  for (const line of lines.slice(-n).reverse()) {
    try {
      const h = JSON.parse(line);
      out.push({
        run: h.run,
        startedAt: h.startedAt ?? null,
        endedAt: h.endedAt ?? null,
        durationMs: h.durationMs ?? null,
        closedBy: h.closedBy ?? null,
        outcome: h.outcome ?? null,
        blocker: h.blocker ?? null,
        blockerDetail: h.blockerDetail ?? null,
        runnableTasksAtStop: h.runnableTasksAtStop ?? 0,
        crashes: h.crashes ?? [],
        totalTokens: h.totalTokens ?? 0,
        // null = no role reported a cost (unknown, not $0).
        totalCostUsd: h.totalCostUsd ?? null,
        // false = some role reported no cost: totalCostUsd is a lower bound.
        costComplete: h.costComplete ?? null,
      });
    } catch {
      /* one bad line doesn't hide the rest */
    }
  }
  return out;
}

/** Model and effort a role runs with, with where each came from. Mirrors
 *  session.ts: an explicit adapter_config.model beats the tier's model; the
 *  tier's effort applies either way. */
export function describeRoleModel(role, def) {
  let tier = null;
  let tierError = null;
  try {
    tier = resolveRoleCostTier({ role, def }) ?? null;
  } catch (err) {
    tierError = err.message;
  }
  const explicit = role.adapter_config?.model || null;
  return {
    runtime: role.runtime ?? def.runtime ?? 'claude',
    model: explicit ?? tier?.model ?? null,
    modelSource: explicit ? 'adapter_config' : tier ? 'tier' : 'runtime default',
    effort: tier?.effort ?? null,
    tier: tier?.tier ?? null,
    tierError,
  };
}

/** runtime.json's status when no daemon answers for the org: a 'running'
 *  record whose pid is gone, or now another process's, is a crashed run
 *  (#573) — the same rule `org status` applies. */
export function recordedStatus(runtime) {
  const status = runtime?.status ?? 'never run';
  if (status === 'running' && typeof runtime.pid === 'number') {
    if (recordedPidLiveness(runtime.pid, runtime.pidStart) !== 'alive') return 'crashed';
  }
  return status;
}

/** The org's run status by Org Runtime v2's own records: 'running' when a
 *  daemon hosts it, else runtime.json's recordedStatus ('stopped', 'crashed',
 *  ...); null when the org has no runtime.json. */
export function orgRuntimeStatus(root, org) {
  if (hostingDaemon(root, org)) return 'running';
  const runtime = readJson(path.join(orgDir(root, org), 'runtime.json'));
  return runtime ? recordedStatus(runtime) : null;
}

/** Whether `org` runs for `root` by Org Runtime v2's own records: true when a
 *  daemon hosts it or runtime.json records a run whose pid is alive; false when
 *  runtime.json records anything else (a crashed run included); null when the
 *  org has no runtime.json, so only older state files can tell. */
export function orgRunningState(root, org) {
  const status = orgRuntimeStatus(root, org);
  return status === null ? null : status === 'running';
}

/** The org's task DAG: the daemon's live list while it hosts the org, else
 *  the one in runtime.json's last checkpoint. */
const taskList = (isLive, live, runtime) =>
  (isLive ? live.tasks : runtime?.checkpoint?.tasks) ?? [];

/** The org's own tasks, read the way runtimeView reads them. */
export async function orgTasks(root, org) {
  const live = await liveStatus(root, org);
  const runtime = readJson(path.join(orgDir(root, org), 'runtime.json'));
  return taskList(!!(live && !live.unreachable), live, runtime);
}

/** orgRunningState as a plain yes/no, for refusing a destructive write. */
export const orgIsRunning = (root, org) => orgRunningState(root, org) === true;

/** Whether the on-disk definition still matches the operator's signature
 *  (#502). The dashboard never signs; a `notice` names the command that does. */
export function orgSignatureState(root, org) {
  const raw = readJson(path.join(monomindDir(root), 'orgs', `${org}.json`));
  if (!raw) return { state: 'missing', enforced: orgSignatureEnforced(), notice: null };
  let check;
  try {
    check = verifyOrgDef(root, org, raw);
  } catch (err) {
    check = { ok: false, reason: 'invalid-signature', message: err.message };
  }
  return {
    state: check.ok ? 'signed' : check.reason,
    enforced: orgSignatureEnforced(),
    notice: check.ok ? null : `run 'monomind org sign ${org}' to sign the changed definition`,
  };
}

export async function runtimeView(root, org) {
  const raw = readJson(path.join(monomindDir(root), 'orgs', `${org}.json`));
  if (!raw) return null;
  const parsed = OrgDefSchema.safeParse(raw);
  // Defaults (run_config) come from the schema; an invalid definition still
  // renders, with the problems listed.
  const def = parsed.success ? parsed.data : { ...raw, run_config: raw.run_config ?? {} };
  const rc = def.run_config ?? {};
  const runtime = readJson(path.join(orgDir(root, org), 'runtime.json'));
  const live = await liveStatus(root, org);
  const isLive = !!(live && !live.unreachable);
  const run = (isLive ? live.run : null) ?? runtime?.run ?? null;
  const digest = run ? readRunDigest(root, org, run) : null;
  const liveRoles = new Map((isLive ? (live.roles ?? []) : []).map((r) => [r.id, r]));
  const pendingRoles = new Set(isLive ? (live.pendingRoles ?? []) : []);

  const roles = (def.roles || []).map((r) => {
    const lr = liveRoles.get(r.id);
    return {
      id: r.id,
      title: r.title || r.id,
      reportsTo: r.reports_to ?? null,
      ...describeRoleModel(r, def),
      status: lr?.status ?? (pendingRoles.has(r.id) ? 'not started' : isLive ? 'idle' : 'stopped'),
      usage: digest?.usage[r.id] ?? zeroUsage(),
      lastActivity: digest?.lastActivity[r.id] ?? null,
    };
  });
  const totals = roles.reduce((t, r) => {
    for (const k of Object.keys(t)) {
      if (k === 'costComplete') t[k] = t[k] && r.usage[k];
      else t[k] = k === 'cost_usd' ? addCost(t[k], r.usage[k]) : t[k] + r.usage[k];
    }
    return t;
  }, zeroUsage());
  // cost_usd sums only the costs the runtime reported: a lower bound when a
  // role's usage had none.
  totals.costLowerBound = !totals.costComplete && totals.cost_usd !== null;
  const basis = rc.budget_tokens_basis ?? 'uncached';

  return {
    org,
    valid: parsed.success,
    problems: parsed.success
      ? []
      : parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    // Section 7.3 checklist: errors block a save, warnings are advice.
    checklist: parsed.success ? orgChecklist(parsed.data) : { errors: [], warnings: [] },
    signature: orgSignatureState(root, org),
    live: isLive,
    liveError: live?.unreachable ?? null,
    run,
    status: isLive ? 'running' : recordedStatus(runtime),
    closedBy: isLive ? null : (runtime?.closedBy ?? null),
    startedAt: digest?.startedAt ?? null,
    updated: runtime?.updated ?? null,
    idle: isLive && run ? readIdleStatus(root, org, run) : null,
    settings: {
      completion: completionDisplay(rc),
      completion_evidence: !!rc.completion_evidence,
      max_evidence_attempts: rc.max_evidence_attempts ?? 3,
      idle_minutes: rc.idle_minutes ?? 10,
      session_scope: rc.session_scope ?? 'role',
      workspace: rc.workspace ?? 'repo',
      max_concurrent_agents: rc.max_concurrent_agents ?? 4,
    },
    budget: {
      tokens: rc.budget_tokens ?? null,
      basis,
      // Enforcement counts cache tokens only on 'billable'. Pre-split usage
      // (legacy_tokens) is uncached, so it leaves a billable total unknown.
      used:
        basis === 'billable'
          ? totals.legacy_tokens > 0
            ? null
            : totals.tokens
          : totals.tokens_in + totals.tokens_out + totals.legacy_tokens,
    },
    totals,
    roles,
    tasks: taskList(isLive, live, runtime),
    audit: digest?.audit ?? [],
    worktreePreservation: extractWorktreePreservation(digest?.audit ?? []),
    history: readRecentHistory(root, org),
  };
}

function extractWorktreePreservation(audit) {
  const keptWorktrees = [];
  const savedRefs = [];
  for (const a of audit) {
    if (a.reason === 'worktree-kept' && a.data?.path) {
      keptWorktrees.push({
        roleId: a.data.roleId ?? a.from ?? 'role',
        path: String(a.data.path),
        reason: String(a.data.reason ?? 'kept'),
      });
    } else if (a.reason === 'worktree-ref-saved') {
      const refs =
        Array.isArray(a.data?.savedRefs) && a.data.savedRefs.length
          ? a.data.savedRefs
          : a.data?.savedRef
            ? [a.data.savedRef]
            : [];
      for (const ref of refs) {
        savedRefs.push({
          roleId: a.data?.roleId ?? a.from ?? 'role',
          ref: String(ref),
          headSha: a.data?.headSha ? String(a.data.headSha) : undefined,
        });
      }
    }
  }
  return { keptWorktrees, savedRefs };
}

export {
  assertValidOrgDef,
  ConfigRejected,
  orgChecklist,
  patchOrgConfig,
  patchOrgRole,
} from './org-config-patch.mjs';
