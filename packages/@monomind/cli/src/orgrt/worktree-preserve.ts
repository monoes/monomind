// packages/@monomind/cli/src/orgrt/worktree-preserve.ts
// Safe lifecycle for org/role git worktrees: verify worktree .git pointers on
// disk before invoking git, detect gitlinks/nested .git, anchor every
// unreferenced reflog tip before removal, keep dirty/ignored/flagged/indeterminate
// trees, and allocate non-colliding paths on the next run.
import { existsSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { projectOrgsDir } from './types.js';
import {
  detectGitlinksOrNestedGit,
  findHiddenIndexFlagFiles,
  firstErrorLine,
  hardenedGitOut,
  parsePorcelainZ,
  REMOVE_TIMEOUT_MS,
  safeRealpath,
  verifiedWorktreeGitDir,
} from './worktree-git.js';
import { findAdminDir, sanitizeRefPart, saveWorktreeCommits } from './worktree-refs.js';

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
    const { dirtyEntries, ignoredFiles } = parsePorcelainZ(
      hardenedGitOut(wtPath, [
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignored=matching',
        '--ignore-submodules=all',
      ]),
    );
    if (dirtyEntries > 0) return ['dirty', { dirtyEntries }];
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
}): WorktreeCleanupResult {
  const { repoRoot, orgName, runId, roleId, wtPath } = opts;
  if (!existsSync(wtPath)) return { action: 'absent', path: wtPath, roleId };

  const admin = findAdminDir(repoRoot, wtPath);
  const save = () =>
    admin ? saveWorktreeCommits({ repoRoot, adminDir: admin, orgName, roleId, runId }) : undefined;
  const saved = save();
  const savedRefs = [...(saved?.savedRefs ?? [])];
  const refFields = () => (savedRefs.length ? { savedRef: savedRefs[0], savedRefs } : {});
  const headSha = saved?.headSha;
  const keep = (
    reason: WorktreeKeepReason,
    extra: Partial<WorktreeCleanupResult> = {},
  ): WorktreeCleanupResult => ({
    action: 'kept',
    path: wtPath,
    roleId,
    headSha,
    ...refFields(),
    refsComplete: !!saved?.complete,
    reason,
    ...extra,
  });

  if (opts.stillRunning) return keep('role-still-running');
  if (saved && !saved.complete) {
    return keep(saved.reason ?? 'state-unknown', { detail: saved.detail });
  }
  const blocker = inspectWorktree(repoRoot, wtPath, true);
  if (blocker) return keep(...blocker);
  if (!saved) return keep('state-unknown', { detail: 'git lists no worktree here' });

  // Directly before removal: the same commits, and still nothing to lose.
  const again = save();
  for (const ref of again?.savedRefs ?? []) savedRefs.push(ref);
  if (!again?.complete || again.fingerprint !== saved.fingerprint) {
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
    if (res.reason === 'dirty') {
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

  if (existsSync(preferred)) {
    previous = preserveAndRemoveWorktree({
      repoRoot,
      orgName,
      runId: 'previous',
      roleId,
      wtPath: preferred,
    });
    if (previous.action === 'kept') {
      const runSlug = sanitizeRefPart(runId);
      let candidate = join(orgDir, `${baseName}-${runSlug}`);
      for (let i = 2; existsSync(candidate); i++) {
        candidate = join(orgDir, `${baseName}-${runSlug}-${i}`);
      }
      target = candidate;
    }
  }

  hardenedGitOut(repoRoot, ['worktree', 'add', target, 'HEAD', '--detach'], {
    timeout: REMOVE_TIMEOUT_MS,
    keepFilters: true,
  });
  return { path: target, previous };
}

function listLinkedWorktreesUnder(repoRoot: string, dir: string): string[] {
  const resolvedDir = safeRealpath(dir);
  const prefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`;
  const found: string[] = [];
  try {
    const out = hardenedGitOut(repoRoot, ['worktree', 'list', '--porcelain']);
    for (const line of out.split('\n')) {
      if (!line.startsWith('worktree ')) continue;
      const p = line.slice('worktree '.length).trim();
      if (!p) continue;
      if (safeRealpath(p).startsWith(prefix)) found.push(p);
    }
  } catch {
    /* not a git repo or git unavailable */
  }
  return found;
}

export function roleLabelFromWorktreeName(entry: string): string {
  if (entry === 'worktree') return 'shared';
  if (entry.startsWith('worktree-')) return entry.slice('worktree-'.length) || 'role';
  return entry;
}

/** Collect every candidate worktree directory under `orgSubDir` (named
 *  `worktree` / `worktree-*`, plus any linked worktree registered under it). */
export function discoverOrgWorktrees(
  repoRoot: string,
  orgSubDir: string,
): Array<{ path: string; roleId: string }> {
  const candidates = new Map<string, { path: string; roleId: string }>();
  try {
    for (const entry of readdirSync(orgSubDir)) {
      if (entry === 'worktree' || entry.startsWith('worktree-')) {
        const p = join(orgSubDir, entry);
        candidates.set(safeRealpath(p), { path: p, roleId: roleLabelFromWorktreeName(entry) });
      }
    }
  } catch {
    /* ignore */
  }
  for (const p of listLinkedWorktreesUnder(repoRoot, orgSubDir)) {
    const key = safeRealpath(p);
    if (!candidates.has(key)) {
      const name = p.split(sep).pop() || 'worktree';
      candidates.set(key, { path: p, roleId: roleLabelFromWorktreeName(name) });
    }
  }
  return [...candidates.values()];
}
