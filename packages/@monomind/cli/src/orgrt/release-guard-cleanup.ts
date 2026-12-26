// packages/@monomind/cli/src/orgrt/release-guard-cleanup.ts
// CLEAN UP and org_complete semantics when the origin-drift guard stops a
// release org run: remove or list release worktrees under .monomind/orgs/<name>/work/.

import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { OrgBus } from './bus.js';
import { projectOrgsDir } from './types.js';
import { hardenedGitOut } from './worktree-git.js';
import { formatWorktreeNotices, preserveAndRemoveWorktree } from './worktree-preserve.js';

const GIT_TIMEOUT_MS = 15_000;

export interface OriginSnapshot {
  mainSha: string | null;
  versionTags: Set<string>;
}

export interface OriginDrift {
  kind: 'new-tag' | 'main-moved';
  newTags?: string[];
  fromSha?: string;
  toSha?: string;
  message: string;
}

/** Parses `git ls-remote origin refs/heads/main refs/tags/v*` output. */
export function parseLsRemoteOutput(stdout: string): OriginSnapshot {
  let mainSha: string | null = null;
  const versionTags = new Set<string>();
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const [sha, ref] = line.split(/\s+/);
    if (!sha || !ref) continue;
    if (ref === 'refs/heads/main') {
      mainSha = sha;
    } else if (ref.startsWith('refs/tags/v')) {
      const tag = ref.slice('refs/tags/'.length).replace(/\^\{\}$/, '');
      versionTags.add(tag);
    }
  }
  return { mainSha, versionTags };
}

/** Queries `origin` for `refs/heads/main` and `refs/tags/v*` in one bounded
 *  call. Async: the daemon must keep serving its sessions meanwhile. */
export async function snapshotOriginState(repoRoot: string): Promise<OriginSnapshot | null> {
  try {
    const { stdout } = await promisify(execFile)(
      'git',
      ['ls-remote', 'origin', 'refs/heads/main', 'refs/tags/v*'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    );
    return parseLsRemoteOutput(stdout);
  } catch {
    return null;
  }
}

/** Compares two origin snapshots; returns a drift description if a new `v*` tag
 *  appeared or `origin/main` moved. */
export function detectOriginDrift(
  baseline: OriginSnapshot,
  current: OriginSnapshot,
): OriginDrift | null {
  const newTags = [...current.versionTags].filter((t) => !baseline.versionTags.has(t)).sort();
  if (newTags.length > 0) {
    return {
      kind: 'new-tag',
      newTags,
      message: `origin gained new release tag(s) mid-run: ${newTags.join(', ')}`,
    };
  }
  if (baseline.mainSha && current.mainSha && baseline.mainSha !== current.mainSha) {
    return {
      kind: 'main-moved',
      fromSha: baseline.mainSha,
      toSha: current.mainSha,
      message: `origin/main moved mid-run from ${baseline.mainSha.slice(0, 7)} to ${current.mainSha.slice(0, 7)}`,
    };
  }
  return null;
}

export interface ReleaseWorktreeCleanup {
  removed: string[];
  remaining: Array<{ path: string; error: string }>;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Parse `worktree <path>` entries from `git worktree list --porcelain`. */
function listGitWorktrees(repoRoot: string): string[] {
  try {
    return hardenedGitOut(repoRoot, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Remove the clean linked worktrees directly in `.monomind/orgs/<orgName>/work/`,
 *  after anchoring their commits. Those with work in them, or that fail to
 *  remove (e.g. locked), are listed in `remaining`; a linked `work/` directory
 *  and worktrees outside it are untouched. With `stillRunning` nothing is
 *  removed: a role that has not ended may be working in any of them. */
export function cleanupReleaseWorktrees(
  repoRoot: string,
  orgName: string,
  opts: { stillRunning?: boolean } = {},
): ReleaseWorktreeCleanup {
  const removed: string[] = [];
  const remaining: Array<{ path: string; error: string }> = [];
  const workRoot = join(projectOrgsDir(repoRoot), orgName, 'work');
  try {
    if (!lstatSync(workRoot).isDirectory()) {
      remaining.push({ path: workRoot, error: 'not a real directory — left untouched' });
      return { removed, remaining };
    }
  } catch {
    return { removed, remaining };
  }

  const prefix = `${safeRealpath(workRoot)}${sep}`;
  for (const wtPath of listGitWorktrees(repoRoot)) {
    if (!safeRealpath(wtPath).startsWith(prefix)) continue;
    const res = preserveAndRemoveWorktree({
      repoRoot,
      orgName,
      runId: 'release-cleanup',
      roleId: 'release',
      wtPath,
      workDir: workRoot,
      stillRunning: opts.stillRunning,
    });
    const { refMsg } = formatWorktreeNotices(orgName, res);
    if (refMsg) console.warn(`[orgrt] ${refMsg}`);
    if (res.action === 'removed') removed.push(wtPath);
    else if (res.action === 'kept') {
      const why = res.detail ? `${res.reason}: ${res.detail}` : String(res.reason);
      remaining.push({ path: wtPath, error: why });
    }
  }

  try {
    hardenedGitOut(repoRoot, ['worktree', 'prune']);
  } catch {
    /* best-effort */
  }

  return { removed, remaining };
}

/** Build the human-readable org_complete summary for an origin-drift stop. */
export function formatOriginDriftSummary(
  driftMessage: string,
  cleanup: ReleaseWorktreeCleanup,
): string {
  const parts = [`aborted on origin drift: ${driftMessage}`];
  if (cleanup.removed.length > 0) {
    parts.push(`removed release worktree(s): ${cleanup.removed.join(', ')}`);
  }
  if (cleanup.remaining.length > 0) {
    const listed = cleanup.remaining.map((r) => `${r.path} (${r.error})`).join('; ');
    parts.push(`remaining release worktree(s) to clean up manually: ${listed}`);
  }
  parts.push('release lock released');
  return parts.join('; ');
}

/** The end of an origin-drift stop, once the roles were told to stop. */
export function finishOriginDrift(
  repoRoot: string,
  orgName: string,
  run: { bus: OrgBus; originDrift?: OriginDrift },
  stillRunning: boolean,
): void {
  const cleanup = cleanupReleaseWorktrees(repoRoot, orgName, { stillRunning });
  if (run.originDrift) emitOriginDriftComplete(run.bus, run.originDrift, cleanup);
}

/** Emit the `org-complete` status event with partial/external semantics so
 *  history.jsonl and run reports capture the drift blocker and cleanup result. */
function emitOriginDriftComplete(
  bus: OrgBus,
  drift: OriginDrift,
  cleanup: ReleaseWorktreeCleanup,
): void {
  const summary = formatOriginDriftSummary(drift.message, cleanup);
  bus.emit({
    type: 'status',
    from: 'release-guard',
    reason: 'org-complete',
    msg: `run outcome: partial (blocker: external — ${drift.message})`,
    data: {
      outcome: 'partial',
      summary,
      blocker: 'external',
      blockerDetail: drift.message,
      cleanup,
      drift,
    },
  });
}
