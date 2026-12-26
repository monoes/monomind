// packages/@monomind/cli/src/orgrt/worktree-sweep.ts
// Org-start sweep for kept worktrees: re-inspect every kept tree of the org
// using the same preservation rules, reclaim those that are now clean, never
// delete dirty trees, and report one summary line with remaining count,
// bounded total size, and location.
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { projectOrgsDir } from './types.js';
import { hardenedGitOut } from './worktree-git.js';
import {
  discoverOrgWorktrees,
  formatWorktreeNotices,
  preserveAndRemoveWorktree,
  type WorktreeCleanupResult,
} from './worktree-preserve.js';

const DEFAULT_SIZE_BUDGET_MS = 500;
const DEFAULT_MAX_STAT_ENTRIES = 50_000;

export interface KeptWorktreeSweepResult {
  reclaimed: WorktreeCleanupResult[];
  remaining: WorktreeCleanupResult[];
  savedRefNotices: string[];
  totalBytes: number;
  sizeTruncated: boolean;
  summaryLine?: string;
}

export function formatHumanBytes(bytes: number, truncated = false): string {
  const prefix = truncated ? '>=' : '';
  if (bytes < 1024) return `${prefix}${bytes} B`;
  const units = ['KB', 'MB', 'GB'] as const;
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  const rounded =
    value >= 100 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, '');
  return `${prefix}${rounded} ${units[unitIdx]}`;
}

/** Measure total apparent byte size across `roots` within a wall-clock and
 *  entry budget, without following symlinks. */
export function measureDirsBounded(
  roots: readonly string[],
  budgetMs = DEFAULT_SIZE_BUDGET_MS,
  maxEntries = DEFAULT_MAX_STAT_ENTRIES,
): { bytes: number; truncated: boolean } {
  const deadline = Date.now() + Math.max(1, budgetMs);
  let bytes = 0;
  let entries = 0;
  const stack: string[] = [...roots];

  while (stack.length > 0) {
    if (entries >= maxEntries || Date.now() >= deadline) {
      return { bytes, truncated: true };
    }
    const current = stack.pop()!;
    entries++;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(current);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      let children: string[];
      try {
        children = readdirSync(current);
      } catch {
        continue;
      }
      for (const name of children) {
        stack.push(join(current, name));
      }
    } else if (st.isFile()) {
      bytes += st.size;
    }
  }

  return { bytes, truncated: false };
}

/** Re-inspect every kept worktree belonging to `orgName` at org start:
 *  remove any tree that is now clean (anchoring unreferenced commits first),
 *  never delete dirty trees, and return a single summary line when any remain. */
export function sweepKeptWorktreesAtStart(opts: {
  repoRoot: string;
  orgName: string;
  sizeBudgetMs?: number;
  maxStatEntries?: number;
}): KeptWorktreeSweepResult {
  const { repoRoot, orgName } = opts;
  const orgDir = join(projectOrgsDir(repoRoot), orgName);
  if (!existsSync(orgDir)) {
    return {
      reclaimed: [],
      remaining: [],
      savedRefNotices: [],
      totalBytes: 0,
      sizeTruncated: false,
    };
  }

  const candidates = discoverOrgWorktrees(orgDir);
  if (candidates.length === 0) {
    return {
      reclaimed: [],
      remaining: [],
      savedRefNotices: [],
      totalBytes: 0,
      sizeTruncated: false,
    };
  }

  const reclaimed: WorktreeCleanupResult[] = [];
  const remaining: WorktreeCleanupResult[] = [];
  const savedRefNotices: string[] = [];

  for (const { path: wtPath, roleId } of candidates) {
    const res = preserveAndRemoveWorktree({
      repoRoot,
      orgName,
      runId: 'start-sweep',
      roleId,
      wtPath,
    });
    const { refMsg } = formatWorktreeNotices(orgName, res);
    if (refMsg) savedRefNotices.push(refMsg);
    // Not ours, or a live run's: untouched and not counted.
    if (res.reason === 'live-run' || res.reason === 'not-a-role-tree') continue;
    if (res.action === 'removed') reclaimed.push(res);
    else if (res.action === 'kept') remaining.push(res);
  }

  if (reclaimed.length > 0) {
    try {
      hardenedGitOut(repoRoot, ['worktree', 'prune']);
    } catch {
      /* best-effort */
    }
  }

  if (remaining.length === 0) {
    return {
      reclaimed,
      remaining,
      savedRefNotices,
      totalBytes: 0,
      sizeTruncated: false,
    };
  }

  const measured = measureDirsBounded(
    remaining.map((r) => r.path),
    opts.sizeBudgetMs ?? DEFAULT_SIZE_BUDGET_MS,
    opts.maxStatEntries ?? DEFAULT_MAX_STAT_ENTRIES,
  );
  const sizeLabel = formatHumanBytes(measured.bytes, measured.truncated);
  const noun = remaining.length === 1 ? 'kept worktree remains' : 'kept worktrees remain';
  const reclaimedSuffix = reclaimed.length > 0 ? ` (${reclaimed.length} now-clean reclaimed)` : '';
  const summaryLine = `org ${orgName}: ${remaining.length} ${noun} (${sizeLabel}) under ${orgDir}${reclaimedSuffix}`;

  return {
    reclaimed,
    remaining,
    savedRefNotices,
    totalBytes: measured.bytes,
    sizeTruncated: measured.truncated,
    summaryLine,
  };
}
