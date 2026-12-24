// packages/@monomind/cli/src/orgrt/checkpoint-ops.ts
// Extracted from daemon.ts — replay, resume, branch checkpoint operations.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveOrgDefBlueprints } from '../catalog/blueprints.js';
import { writeJsonFileAtomic } from '../shared/json-file.js';
import { OrgBus } from './bus.js';
import {
  isCheckpointExpired,
  migrateCheckpoint,
  type OrgCheckpoint,
  validateCheckpoint,
} from './checkpoint.js';
import type { OrgDaemon, RunningOrg } from './daemon.js';
import { expandOrgPolicyPathVars, promptVarsFor } from './prompt-vars.js';
import { type BusEvent, OrgDefSchema, projectOrgsDir, RUN_ID_RE } from './types.js';

/** Time-travel debugging: replay from a specific checkpoint by run ID.
 *  Creates a fresh daemon instance and replays events from the target run's bus.jsonl. */
export async function replayFrom(
  daemon: OrgDaemon,
  name: string,
  run: string,
  opts?: { overwriteCheckpoint?: boolean },
): Promise<RunningOrg | null> {
  // A replay run dir (`replay-…`) can itself be replayed, as before this guard existed.
  if (!RUN_ID_RE.test(run) && !/^replay-[A-Za-z0-9-]+$/.test(run))
    throw new Error(`invalid run id: ${run}`);
  // The replay registers under the org's name and writes runtime.json: over a
  // live, starting or stopping run it would clobber that run's state.
  if (daemon.orgs.has(name) || daemon.startingOrgs.has(name) || daemon.stopping.has(name)) {
    throw new Error(`org ${name} is running — stop it before replaying`);
  }
  const runDir = join(projectOrgsDir(daemon.root), name, run);
  if (!existsSync(runDir)) return null;

  const busFile = join(runDir, 'bus.jsonl');
  if (!existsSync(busFile)) return null;

  // Create a replay org with a fresh run ID
  const replayRun = `replay-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const replayDir = join(projectOrgsDir(daemon.root), name, replayRun);
  mkdirSync(replayDir, { recursive: true });

  // Read original events
  const events = readFileSync(busFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l) as BusEvent;
      } catch {
        return null;
      }
    })
    .filter((e): e is BusEvent => e !== null);

  if (!events.length) return null;

  // Load org definition
  const defPath = join(projectOrgsDir(daemon.root), `${name}.json`);
  if (!existsSync(defPath)) return null;

  const parsedDef = OrgDefSchema.parse(JSON.parse(readFileSync(defPath, 'utf8')));
  const bp = resolveOrgDefBlueprints(parsedDef, daemon.root);
  if (bp.errors.length) throw new Error(`org ${name}: ${bp.errors.join('; ')}`);
  const def = expandOrgPolicyPathVars(bp.def, promptVarsFor(daemon.root));

  // Create replay bus
  const bus = new OrgBus(name, replayRun, replayDir);
  const MAX_COLLECTED = 1000;
  const collected: BusEvent[] = [];
  bus.subscribe((e) => {
    const slim: BusEvent =
      e.data?.content != null ? { ...e, data: { ...e.data, content: undefined } } : e;
    collected.push(slim);
    if (collected.length > MAX_COLLECTED) collected.splice(0, collected.length - MAX_COLLECTED);
    for (const fn of daemon.globalSubscribers) fn(e);
  });

  const running: RunningOrg = {
    def,
    run: replayRun,
    bus,
    agents: new Map(),
    roleSlots: new Map(),
    bossRoleId: '',
    glossary: [],
    respawning: new Set(),
    busEvents: () => [...collected],
  };

  // Reemit events into the replay bus with updated timestamps
  const startTime = Date.now();
  for (const e of events) {
    const replayEvent: BusEvent = { ...e, org: name, run: replayRun, ts: startTime };
    bus.emit(replayEvent);
  }

  daemon.orgs.set(name, running);
  bus.emit({
    type: 'status',
    msg: `replay started from ${run} (${events.length} events replayed)`,
  });
  // Preserve an existing resumable checkpoint in runtime.json unless the
  // caller explicitly opted into overwriting it.
  const rtPath = join(projectOrgsDir(daemon.root), name, 'runtime.json');
  let hasCheckpoint = false;
  if (!opts?.overwriteCheckpoint && existsSync(rtPath)) {
    try {
      const existing = JSON.parse(readFileSync(rtPath, 'utf8')) as { checkpoint?: unknown };
      hasCheckpoint = existing?.checkpoint != null;
    } catch {
      /* unreadable runtime.json — safe to overwrite */
    }
  }
  if (!hasCheckpoint) {
    daemon.persistState(name, 'running', replayRun);
  }
  await bus.flush();
  return running;
}

/** Resume a previous run from its checkpoint (runtime.json state). Reconstructs
 *  the org's agents and mailboxes from the persisted state, enabling
 *  run recovery after crashes/stops. Wired to `org resume-from` — full state
 *  restoration including mailbox queues, policy counters, and session state,
 *  with checkpoint TTL and checksum validation. Returns the resumed RunningOrg or null. */
export async function resumeOrg(daemon: OrgDaemon, name: string): Promise<RunningOrg | null> {
  const rtPath = join(projectOrgsDir(daemon.root), name, 'runtime.json');
  if (!existsSync(rtPath)) {
    console.error('resumeOrg failed: runtime.json missing for', name);
    return null;
  }

  interface RuntimeState {
    status?: string;
    run?: string;
    checkpoint?: OrgCheckpoint;
    abandonedRoles?: string[];
  }

  let rt: RuntimeState | undefined;
  try {
    rt = JSON.parse(readFileSync(rtPath, 'utf8'));
  } catch (err) {
    console.error(
      'resumeOrg failed: invalid JSON in runtime.json for',
      name,
      err instanceof Error ? err.message : err,
    );
    return null;
  }

  // Allow resume from 'stopped' or 'crashed' orgs - the checkpoint contains the running state to restore
  if (!rt?.run || !rt?.checkpoint) {
    console.error(
      'resumeOrg failed: invalid runtime state for',
      name,
      'status:',
      rt?.status,
      'run:',
      rt?.run,
      'checkpoint:',
      !!rt?.checkpoint,
    );
    return null;
  }

  // Pattern 3: Checkpoint TTL validation - expire stale checkpoints
  if (rt.checkpoint && isCheckpointExpired(rt.checkpoint)) {
    console.error(
      'resumeOrg failed: checkpoint expired for',
      name,
      'updated:',
      rt.checkpoint.updated,
    );
    return null;
  }

  // Pattern 3: Checksum validation - detect corrupted state. Migrate an
  // older-schema checkpoint (verifying ITS OWN stored checksum first) before
  // checking it against the current version — see migrateCheckpoint's doc.
  if (rt.checkpoint) {
    const migrated = migrateCheckpoint(rt.checkpoint);
    if (!migrated || !validateCheckpoint(migrated)) {
      console.error('resumeOrg failed: checkpoint validation failed for', name);
      return null;
    }
    rt.checkpoint = migrated;
  }

  // Load the org definition
  const defPath = join(projectOrgsDir(daemon.root), `${name}.json`);
  if (!existsSync(defPath)) {
    console.error('resumeOrg failed: org definition missing for', name);
    return null;
  }

  try {
    return await daemon.startOrg(name, undefined, { resume: true });
  } catch (err) {
    console.error('resumeOrg failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** Snapshot a run's event log (bus.jsonl) into a new run directory for replay,
 *  tagged with a `.branch-source` marker recording its origin. This is a
 *  point-in-time snapshot for replay/inspection — it does not execute the
 *  branch as a "what-if" scenario. `root` is the org root directory
 *  (equivalent to `OrgDaemon.root` / the CLI's `ctx.cwd`).
 *
 *  `label` does NOT name the new run (#292): the run id is generated here so it
 *  stays a filesystem-safe, time-ordered id like every other run id. The label
 *  is a free-text note, recorded in `.branch-source` so the snapshot carries the
 *  reason it was taken. Callers read the generated id from the return value —
 *  or, from the CLI, from `org branch --format json`. */
export function branchCheckpoint(
  root: string,
  name: string,
  run: string,
  label: string,
): { ok: true; branchRun: string } | { ok: false; error: string } {
  const runDir = join(projectOrgsDir(root), name, run);
  if (!existsSync(runDir)) {
    return { ok: false, error: `run ${run} not found for org ${name}` };
  }

  const branchRun = `branch-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const branchDir = join(projectOrgsDir(root), name, branchRun);

  try {
    mkdirSync(branchDir, { recursive: true });
    // Copy bus.jsonl to branch (C4: atomic — partial copy on crash leaves
    // a branch that can't replay its event log).
    const busFile = join(runDir, 'bus.jsonl');
    if (existsSync(busFile)) {
      const busContent = readFileSync(busFile, 'utf8');
      const branchBusFile = join(branchDir, 'bus.jsonl');
      // Atomic write for raw (non-JSON) content: tmp + rename.
      const tmp = `${branchBusFile}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, busContent, 'utf8');
      renameSync(tmp, branchBusFile);
    }
    // Create branch marker file (atomic)
    writeJsonFileAtomic(join(branchDir, '.branch-source'), {
      from: run,
      label,
      branchedAt: new Date().toISOString(),
    });
    return { ok: true, branchRun };
  } catch (err) {
    return {
      ok: false,
      error: `failed to create branch: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
