// packages/@monomind/cli/src/commands/org-observe-checkpoint.ts
//
// `monomind org replay | resume-from | branch | decisions` — checkpoint
// replay, resume and branching, and decision traces.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { branchCheckpoint } from '../orgrt/checkpoint-ops.js';
import { readRunEvents } from '../orgrt/reporting.js';
import { projectOrgsDir } from '../orgrt/types.js';
import { output } from '../output.js';
import type { CommandContext, CommandResult } from '../types.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { orgJson, printOrgJson, resolveRun } from './org-observe-shared.js';

const log = (text: string): void => {
  console.log(text);
};

/** `org replay <org> <run-id>` — time-travel debugging: re-emit a past run's bus
 *  events into a fresh replay run for inspection. This is event-log replay only —
 *  it does not restart agent execution or restore live sessions. To actually
 *  resume an org's execution from where it left off, use `org run --resume`. */
export const replayAction = async (ctx: CommandContext, name: string): Promise<CommandResult> => {
  const run = ctx.args[1];
  if (!run) {
    return { success: false, message: 'usage: org replay <org> <run-id>' };
  }

  const runDir = join(projectOrgsDir(ctx.cwd), name, run);
  if (!existsSync(runDir)) {
    return { success: false, message: `run ${run} not found for org ${name}` };
  }

  const busFile = join(runDir, 'bus.jsonl');
  if (!existsSync(busFile)) {
    return { success: false, message: `no bus events found for run ${run}` };
  }

  log(output.info(`Replaying org ${name} events from checkpoint ${run}...`));

  // Create daemon and replay the bus events for debugging/inspection
  const { OrgDaemon } = await import('../orgrt/daemon.js');
  const daemon = new OrgDaemon(ctx.cwd, { forward: false });

  const overwriteCheckpoint = Boolean(
    ctx.flags['overwrite-checkpoint'] || ctx.flags.overwriteCheckpoint,
  );
  const resumed = await daemon.replayFrom(name, run, { overwriteCheckpoint });
  if (!resumed) {
    return {
      success: false,
      message: `replay failed - check bus.jsonl and org config for ${name} are valid`,
    };
  }

  log(output.success(`Org ${name} events replayed from ${run} as run ${resumed.run}`));
  log(output.info(`Use: monomind org logs ${name} --run ${resumed.run} to inspect events.`));
  log(
    output.info(
      `This is debug replay only — it does not restart agent execution. To resume live execution, use: monomind org run ${name} --resume`,
    ),
  );

  return { success: true, message: `replayed events from checkpoint ${run} as ${resumed.run}` };
};

/** PID of a live `org serve` daemon for this project, or null. Mirrors
 *  runAction's `liveServeDaemonPid` (commands/org-control.ts) — duplicated
 *  rather than imported because that function wasn't exported when this copy
 *  was written and this file was scoped to not touch org.ts. Liveness is confirmed against the pid
 *  itself, not just heartbeat-file presence, since a SIGKILLed daemon leaves
 *  a stale heartbeat behind; a stamp older than a few beats (daemon beats
 *  every 30s) means it's gone or wedged. */
function liveServeDaemonPid(cwd: string): number | null {
  try {
    const hb = JSON.parse(readFileSync(join(monomindDir(cwd), 'serve-heartbeat.json'), 'utf8')) as {
      pid?: number;
      updatedAt?: string;
    };
    if (typeof hb.pid !== 'number' || hb.pid === process.pid) return null;
    const age = Date.now() - Date.parse(hb.updatedAt ?? '');
    if (!Number.isFinite(age) || age > 3 * 60_000) return null;
    process.kill(hb.pid, 0); // throws if the process is gone
    return hb.pid;
  } catch {
    return null;
  }
}

/** `org resume-from <org>` — resume live execution from the org's persisted
 *  checkpoint (runtime.json): restores mailbox queues, policy/token counters,
 *  and session state, subject to checkpoint TTL and checksum validation. Unlike
 *  `replay`, this restarts real agent execution via `startOrg(..., { resume: true })`. */
export const resumeFromAction = async (
  ctx: CommandContext,
  name: string,
): Promise<CommandResult> => {
  // A live `org serve` daemon (or another `org run`) may already own this
  // org's execution. Building a fresh in-process OrgDaemon and resuming
  // unconditionally — as this action used to — puts two processes on one
  // runtime.json/broker lease and spawns a second set of role sessions
  // against the same shared git workspace, since the fresh daemon's
  // duplicate-start guard (`this.orgs.has(name)`) is scoped to its own empty
  // in-memory map and never sees the other process. `runAction` (org.ts)
  // already guards this by handing the request to the live daemon via a
  // runfile instead of racing it — but that runfile mechanism only carries a
  // plain "start" request (pollRunfiles/org.ts calls `daemon.startOrg(name,
  // task)` with no resume option), so it can't be reused for a resume
  // request without also touching org.ts. Refuse instead of racing the live
  // daemon.
  const serveOwner = liveServeDaemonPid(ctx.cwd);
  if (serveOwner != null) {
    log(
      output.error(
        `org ${name}: a live serve daemon (pid ${serveOwner}) already owns this project's orgs — refusing to start a second execution here.`,
      ),
    );
    log(
      output.info(
        `Check it against the live daemon instead: monomind org status ${name} / org decisions ${name} / org gates ${name}. ` +
          `To resume from checkpoint yourself, stop the live daemon first (monomind org stop) or let it pick the org back up on its own schedule.`,
      ),
    );
    return {
      success: false,
      message: `org ${name}: already owned by live serve daemon (pid ${serveOwner}) — refused to avoid a duplicate execution`,
    };
  }

  log(output.info(`Resuming org ${name} from checkpoint...`));

  const { OrgDaemon } = await import('../orgrt/daemon.js');
  const daemon = new OrgDaemon(ctx.cwd, { forward: false });

  const resumed = await daemon.resumeOrg(name);
  if (!resumed) {
    return {
      success: false,
      message: `resume failed for ${name} - check runtime.json checkpoint is present, unexpired, and valid`,
    };
  }

  log(output.success(`Org ${name} resumed - ${resumed.agents.size} role(s) restored`));
  log(output.info(`Stop with: monomind org stop ${name}`));

  return { success: true, message: `resumed ${name} - ${resumed.agents.size} role(s) restored` };
};

/** `org branch <org> <run-id> <label> [--format json]` — snapshot a run's event
 *  log for replay. This is NOT an executable what-if scenario: it copies
 *  bus.jsonl into a new run directory tagged with a `.branch-source` marker so
 *  it can be inspected or replayed later; it does not fork or re-run agent
 *  execution. Delegates to the shared, atomic (tmp+rename) implementation in
 *  checkpoint-ops.ts.
 *
 *  `<label>` is a note recorded in `.branch-source`, not the new run's name —
 *  the run id is generated. `--format json` reports that generated id as a
 *  field so a scripted caller can feed it to `org replay` without scraping the
 *  human-readable line (#292). */
export const branchAction = async (ctx: CommandContext, name: string): Promise<CommandResult> => {
  const run = ctx.args[1];
  const label = ctx.args[2];
  if (!run || !label) {
    return { success: false, message: 'usage: org branch <org> <run-id> <label>' };
  }

  const result = branchCheckpoint(ctx.cwd, name, run, label);
  if (!result.ok) {
    return { success: false, message: result.error };
  }

  if (orgJson(ctx))
    return printOrgJson({ v: 1, org: name, run: result.branchRun, from: run, label });

  log(output.success(`Snapshotted ${run} as run ${result.branchRun} (label: "${label}")`));
  log(output.info(`Replay it with: monomind org replay ${name} ${result.branchRun}`));
  return { success: true, message: `snapshotted ${run} as run ${result.branchRun}` };
};

/** `org decisions <org> [--run id]` — show Rifft-style decision traces */
export const decisionsAction = async (
  ctx: CommandContext,
  name: string,
): Promise<CommandResult> => {
  const run = resolveRun(ctx.cwd, name, ctx.flags.run);
  if (!run) {
    return { success: false, message: `no runs found for org ${name}` };
  }

  const events = readRunEvents(ctx.cwd, name, run);
  if (!events.length) {
    return { success: false, message: `run ${run} has no recorded events` };
  }

  // Filter decision trace events
  const decisionEvents = events.filter(
    (e) =>
      e.type === 'audit' && e.reason === 'decision-trace' && e.data && typeof e.data === 'object',
  );

  if (orgJson(ctx)) {
    return printOrgJson({
      v: 1,
      org: name,
      run,
      items: decisionEvents.map((e) => ({
        ts: e.ts,
        role: e.from ?? 'system',
        ...(e.data as Record<string, unknown>),
      })),
    });
  }

  if (!decisionEvents.length) {
    log(output.info(`No decision traces found in ${run}`));
    return { success: true };
  }

  log(output.info(`Decision traces for ${name} / ${run} (${decisionEvents.length} decisions):`));
  log(output.info('┌──────────────────┬─────────────┬────────────────────────────────────────┐'));
  log(output.info('│ Role             │ Type        │ Context                                │'));
  log(output.info('├──────────────────┼─────────────┼────────────────────────────────────────┤'));

  for (const e of decisionEvents) {
    const role = e.from ?? 'system';
    const type = (e.data as { decisionType?: string }).decisionType ?? 'unknown';
    const context = (e.data as { context?: string }).context ?? '-';
    log(output.info(`│ ${role.padEnd(16)} │ ${type.padEnd(11)} │ ${context.padEnd(38)} │`));
  }

  log(output.info('└──────────────────┴─────────────┴────────────────────────────────────────┘'));

  return { success: true, message: `${decisionEvents.length} decision traces` };
};
