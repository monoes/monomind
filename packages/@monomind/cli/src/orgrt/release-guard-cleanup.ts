// packages/@monomind/cli/src/orgrt/release-guard-cleanup.ts
// CLEAN UP and org_complete semantics when the origin-drift guard stops a
// release org run: remove or list release worktrees under .monomind/orgs/<name>/work/.

import { execFile, execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { OrgBus } from './bus.js';
import { projectOrgsDir } from './types.js';

const GIT_TIMEOUT_MS = 15_000;
const REMOVE_TIMEOUT_MS = 30_000;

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
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const paths: string[] = [];
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) {
        const p = line.slice('worktree '.length).trim();
        if (p) paths.push(p);
      }
    }
    return paths;
  } catch {
    return [];
  }
}

/** Remove any linked git worktrees strictly inside `.monomind/orgs/<orgName>/work/`.
 *  Worktrees that fail to remove (e.g. locked or busy) are listed in `remaining`
 *  rather than silently dropped; sibling/user worktrees outside that dir are untouched. */
export function cleanupReleaseWorktrees(repoRoot: string, orgName: string): ReleaseWorktreeCleanup {
  const removed: string[] = [];
  const remaining: Array<{ path: string; error: string }> = [];
  const workRoot = join(projectOrgsDir(repoRoot), orgName, 'work');
  if (!existsSync(workRoot)) return { removed, remaining };

  const resolvedRepo = safeRealpath(repoRoot);
  const resolvedWork = safeRealpath(workRoot);
  const prefix = resolvedWork.endsWith(sep) ? resolvedWork : `${resolvedWork}${sep}`;

  for (const wtPath of listGitWorktrees(repoRoot)) {
    const resolvedWt = safeRealpath(wtPath);
    if (resolvedWt === resolvedRepo || !resolvedWt.startsWith(prefix)) continue;
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtPath], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: REMOVE_TIMEOUT_MS,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      removed.push(wtPath);
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim();
      const firstLine = (stderr || (err instanceof Error ? err.message : String(err))).split(
        '\n',
      )[0];
      remaining.push({ path: wtPath, error: firstLine });
    }
  }

  try {
    execFileSync('git', ['worktree', 'prune'], {
      cwd: repoRoot,
      stdio: 'ignore',
      timeout: GIT_TIMEOUT_MS,
    });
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

/** Emit the `org-complete` status event with partial/external semantics so
 *  history.jsonl and run reports capture the drift blocker and cleanup result. */
export function emitOriginDriftComplete(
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
