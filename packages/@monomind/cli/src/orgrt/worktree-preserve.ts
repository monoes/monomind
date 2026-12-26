// packages/@monomind/cli/src/orgrt/worktree-preserve.ts
// Safe lifecycle for org/role git worktrees: verify worktree .git pointers on
// disk before invoking git, detect gitlinks/nested .git, anchor every
// unreferenced reflog tip before removal, keep dirty/ignored/flagged/indeterminate
// trees, and allocate non-colliding paths on the next run.
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { projectOrgsDir } from './types.js';
import { acceptTree, claimTree, heldByLiveRun, isRoleTreeName } from './worktree-accept.js';
import {
  allFiltered,
  detectGitlinksOrNestedGit,
  findHiddenIndexFlagFiles,
  firstErrorLine,
  hardenedGitOut,
  parsePorcelainZ,
  REMOVE_TIMEOUT_MS,
  safeRealpath,
  verifiedWorktreeGitDir,
} from './worktree-git.js';
import { findWorktreeInside, sanitizeRefPart, saveWorktreeCommits } from './worktree-refs.js';

export { REGENERATED_IGNORED_DIRS } from './worktree-git.js';

const IN_PROGRESS_GIT_OPS = [
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
] as const;

export type WorktreeKeepReason =
  | 'dirty'
  | 'ignored-files'
  | 'hidden-index-flags'
  | 'gitlink-or-nested-git'
  | 'in-progress-git-op'
  | 'role-still-running'
  | 'live-run'
  | 'not-a-role-tree'
  | 'state-unknown'
  | 'ref-write-failed'
  | 'remove-failed';

export interface WorktreeCleanupResult {
  action: 'absent' | 'removed' | 'kept';
  path: string;
  roleId: string;
  headSha?: string;
  savedRef?: string;
  savedRefs?: string[];
  /** Every commit the tree holds is reachable from a ref. */
  refsComplete?: boolean;
  reason?: WorktreeKeepReason;
  detail?: string;
  dirtyEntries?: number;
  ignoredFiles?: string[];
  ignoredCount?: number;
  flaggedFiles?: string[];
}

export interface WorktreeAllocationResult {
  path: string;
  previous?: WorktreeCleanupResult;
}

type Blocker = [WorktreeKeepReason, Partial<WorktreeCleanupResult>?];

/** Why `wtPath` must be kept, or null. `scanNested` is the one costly check,
 *  skipped when repeating the others just before removal. */
function inspectWorktree(repoRoot: string, wtPath: string, scanNested: boolean): Blocker | null {
  try {
    const verified = verifiedWorktreeGitDir(repoRoot, wtPath);
    if (!verified.ok) return ['state-unknown', { detail: verified.detail }];
    const toplevel = hardenedGitOut(wtPath, ['rev-parse', '--show-toplevel']).trim();
    if (!toplevel || safeRealpath(toplevel) !== safeRealpath(wtPath)) {
      return ['state-unknown', { detail: 'directory is not an active git worktree root' }];
    }
    const inner = findWorktreeInside(repoRoot, wtPath);
    if (inner) return ['gitlink-or-nested-git', { detail: `linked worktree inside it: ${inner}` }];
    // Before any status call: gitlinks (index + HEAD) and nested .git entries.
    if (scanNested) {
      const nested = detectGitlinksOrNestedGit(wtPath);
      if (nested.found) return ['gitlink-or-nested-git', { detail: nested.detail }];
    }
    const flagged = findHiddenIndexFlagFiles(wtPath);
    if (flagged.length > 0) {
      return [
        'hidden-index-flags',
        {
          flaggedFiles: flagged.slice(0, 5),
          detail: `${flagged.length} file(s) with assume-unchanged/skip-worktree`,
        },
      ];
    }
    const { dirtyEntries, modifiedFiles, ignoredFiles } = parsePorcelainZ(
      hardenedGitOut(wtPath, [
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignored=matching',
        '--ignore-submodules=all',
      ]),
    );
    if (dirtyEntries > 0) {
      // Filters are off here, since a role could have configured them, so git
      // compares such a file unfiltered and may list one that nobody changed.
      const unsure = modifiedFiles.length === dirtyEntries && allFiltered(wtPath, modifiedFiles);
      return ['dirty', { dirtyEntries, ...(unsure ? { detail: 'content-filter' } : {}) }];
    }
    if (ignoredFiles.length > 0) {
      return [
        'ignored-files',
        { ignoredFiles: ignoredFiles.slice(0, 5), ignoredCount: ignoredFiles.length },
      ];
    }
    for (const op of IN_PROGRESS_GIT_OPS) {
      if (existsSync(join(verified.gitDir, op))) return ['in-progress-git-op', { detail: op }];
    }
    return null;
  } catch (err) {
    return ['state-unknown', { detail: firstErrorLine(err) }];
  }
}

/** Anchor every commit the tree holds first; then remove `wtPath` ONLY when
 *  its metadata verifies and it has no uncommitted, untracked, non-regenerated
 *  ignored or index-flagged file, no nested repository and no git operation in
 *  progress. Fail closed: any ambiguity keeps the tree. */
export function preserveAndRemoveWorktree(opts: {
  repoRoot: string;
  orgName: string;
  runId: string;
  roleId: string;
  wtPath: string;
  /** A session that may still write here has not ended: save, never remove. */
  stillRunning?: boolean;
  /** The run doing the cleanup; its own claim does not protect the tree. */
  ownRun?: string;
  /** A `work/` directory whose worktrees may have any name. */
  workDir?: string;
}): WorktreeCleanupResult {
  const { repoRoot, orgName, runId, roleId, wtPath, ownRun, workDir } = opts;
  if (!lstatExists(wtPath)) return { action: 'absent', path: wtPath, roleId };

  const accept = () => acceptTree(repoRoot, orgName, wtPath, workDir);
  const tree = accept();
  if (!tree.ok) {
    return { action: 'kept', path: wtPath, roleId, reason: 'not-a-role-tree', detail: tree.why };
  }
  const adminDir = tree.adminDir;
  if (heldByLiveRun(repoRoot, orgName, adminDir, ownRun)) {
    return { action: 'kept', path: wtPath, roleId, reason: 'live-run' };
  }
  const save = () => saveWorktreeCommits({ repoRoot, adminDir, orgName, roleId, runId });
  const saved = save();
  const savedRefs = [...saved.savedRefs];
  const refFields = () => (savedRefs.length ? { savedRef: savedRefs[0], savedRefs } : {});
  const headSha = saved.headSha;
  const keep = (
    reason: WorktreeKeepReason,
    extra: Partial<WorktreeCleanupResult> = {},
  ): WorktreeCleanupResult => ({
    action: 'kept',
    path: wtPath,
    roleId,
    headSha,
    ...refFields(),
    refsComplete: saved.complete,
    reason,
    ...extra,
  });

  if (opts.stillRunning) return keep('role-still-running');
  if (!saved.complete) {
    return keep(saved.reason ?? 'state-unknown', { detail: saved.detail });
  }
  const blocker = inspectWorktree(repoRoot, wtPath, true);
  if (blocker) return keep(...blocker);

  // Directly before removal: the same commits, and still nothing to lose.
  const again = save();
  savedRefs.push(...again.savedRefs);
  if (!again.complete || again.fingerprint !== saved.fingerprint || !accept().ok) {
    return keep('state-unknown', { detail: 'the tree changed while it was being inspected' });
  }
  const late = inspectWorktree(repoRoot, wtPath, false);
  if (late) return keep(...late);

  // --force: without it git runs its own status, with the configured filters.
  try {
    hardenedGitOut(repoRoot, ['worktree', 'remove', '--force', wtPath], {
      timeout: REMOVE_TIMEOUT_MS,
    });
    return { action: 'removed', path: wtPath, roleId, headSha, ...refFields() };
  } catch (err) {
    return keep('remove-failed', { detail: firstErrorLine(err) });
  }
}

/** What a forced removal of a kept tree would discard. Listed reasons only
 *  apply once every commit has a ref. */
const DISCARDED: Partial<Record<WorktreeKeepReason, string>> = {
  dirty: 'the uncommitted and untracked changes',
  'ignored-files': 'those ignored files',
  'hidden-index-flags': 'the local edits to those files',
  'in-progress-git-op': 'the unfinished merge or rebase',
  'remove-failed': 'any file that is not committed',
};

function removalAdvice(res: WorktreeCleanupResult): string {
  const discarded = res.reason && DISCARDED[res.reason];
  if (discarded && res.refsComplete) {
    return `; when done, \`git worktree remove --force "${res.path}"\` removes it and discards ${discarded}`;
  }
  if (res.reason === 'live-run' || res.reason === 'not-a-role-tree') return '';
  if (res.reason === 'role-still-running') {
    return '. Do not force-remove it while the role may still be writing there';
  }
  const lost = !res.refsComplete
    ? 'commits made in it may have no ref and would be lost'
    : res.reason === 'gitlink-or-nested-git'
      ? 'commits made inside its submodule or nested repository have no ref and would be lost'
      : 'its state could not be read, so uncommitted work in it would be lost';
  return `. Do not force-remove it: ${lost}`;
}

export function formatWorktreeNotices(
  orgName: string,
  res: WorktreeCleanupResult,
): { refMsg?: string; keptMsg?: string } {
  const out: { refMsg?: string; keptMsg?: string } = {};
  const refs = res.savedRefs?.length ? res.savedRefs : res.savedRef ? [res.savedRef] : [];
  if (refs.length > 0) {
    const shortSha = res.headSha ? ` (${res.headSha.slice(0, 12)})` : '';
    const branch = `recover-${sanitizeRefPart(res.roleId)}`;
    const primary = refs[0];
    const extra = refs.length > 1 ? ` (+${refs.length - 1} more: ${refs.slice(1).join(', ')})` : '';
    out.refMsg =
      `org ${orgName}: saved unbranched commits from "${res.roleId}" worktree to ${primary}${shortSha}${extra}` +
      ` — inspect: \`git log ${primary}\`, recover: \`git checkout -b ${branch} ${primary}\`, drop: \`git update-ref -d ${primary}\``;
  }
  if (res.action === 'kept') {
    let why: string;
    if (res.reason === 'dirty' && res.detail === 'content-filter') {
      why =
        `${res.dirtyEntries} file(s) under a content filter such as git-lfs may be changed;` +
        ' the filter is not run here, `git status` tells';
    } else if (res.reason === 'dirty') {
      why = `${res.dirtyEntries ?? 'uncommitted/untracked'} uncommitted or untracked change(s)`;
    } else if (res.reason === 'ignored-files') {
      const sample = (res.ignoredFiles ?? []).slice(0, 5).join(', ');
      const more =
        res.ignoredCount && res.ignoredCount > 5 ? ` (+${res.ignoredCount - 5} more)` : '';
      why = `ignored file(s) outside regenerated dirs: ${sample}${more}`;
    } else if (res.reason === 'hidden-index-flags') {
      const sample = (res.flaggedFiles ?? []).slice(0, 5).join(', ');
      why = `assume-unchanged/skip-worktree file(s): ${sample}`;
    } else if (res.reason === 'gitlink-or-nested-git') {
      why = `submodule/gitlink or nested .git (${res.detail ?? 'detected'})`;
    } else if (res.reason === 'in-progress-git-op') {
      why = `in-progress git operation (${res.detail ?? 'unknown'})`;
    } else if (res.reason === 'live-run') {
      why = 'a run that is still live uses it';
    } else if (res.reason === 'not-a-role-tree') {
      why = `not a role worktree: ${res.detail}`;
    } else if (res.reason === 'role-still-running') {
      why = 'its role session had not ended';
    } else if (res.reason === 'ref-write-failed') {
      why = `could not write ref for unbranched commits (${res.detail ?? 'unknown'})`;
    } else if (res.reason === 'remove-failed') {
      why = `git worktree remove failed (${res.detail ?? 'unknown'})`;
    } else {
      why = `could not determine git state (${res.detail ?? 'unknown'})`;
    }
    out.keptMsg =
      `org ${orgName}: kept worktree for "${res.roleId}" at ${res.path} (${why}). ` +
      `Recover with: \`cd "${res.path}" && git status\` (inspect/commit or copy files)${removalAdvice(res)}`;
  }
  return out;
}

/** Whether anything, a dangling link included, is at `path`. */
function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Allocate a fresh detached worktree for a run. If the canonical path already
 *  exists, preserve/remove it first; if it must be kept, allocate a sibling
 *  path suffixed with the run id so the kept tree does not break this run. */
export function allocateRoleWorktree(opts: {
  repoRoot: string;
  orgName: string;
  runId: string;
  roleId: string;
  baseName: string;
}): WorktreeAllocationResult {
  const { repoRoot, orgName, runId, roleId, baseName } = opts;
  const orgDir = join(projectOrgsDir(repoRoot), orgName);
  const preferred = join(orgDir, baseName);
  let previous: WorktreeCleanupResult | undefined;
  let target = preferred;

  if (lstatExists(preferred)) {
    previous = preserveAndRemoveWorktree({
      repoRoot,
      orgName,
      runId: 'previous',
      roleId,
      wtPath: preferred,
      ownRun: undefined,
    });
    if (previous.action === 'kept') {
      const runSlug = sanitizeRefPart(runId);
      let candidate = join(orgDir, `${baseName}-${runSlug}`);
      for (let i = 2; lstatExists(candidate); i++) {
        candidate = join(orgDir, `${baseName}-${runSlug}-${i}`);
      }
      target = candidate;
    }
  }

  hardenedGitOut(repoRoot, ['worktree', 'add', target, 'HEAD', '--detach'], {
    timeout: REMOVE_TIMEOUT_MS,
    keepFilters: true,
  });
  claimTree(repoRoot, target, orgName, runId);
  return { path: target, previous };
}

export function roleLabelFromWorktreeName(entry: string): string {
  if (entry === 'worktree') return 'shared';
  if (entry.startsWith('worktree-')) return entry.slice('worktree-'.length) || 'role';
  return entry;
}

/** The entries of `orgSubDir` named like role trees; `acceptTree` judges them. */
export function discoverOrgWorktrees(orgSubDir: string): Array<{ path: string; roleId: string }> {
  try {
    return readdirSync(orgSubDir)
      .filter(isRoleTreeName)
      .map((entry) => ({ path: join(orgSubDir, entry), roleId: roleLabelFromWorktreeName(entry) }));
  } catch {
    return [];
  }
}
