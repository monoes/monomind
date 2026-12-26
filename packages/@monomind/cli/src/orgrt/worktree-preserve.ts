// packages/@monomind/cli/src/orgrt/worktree-preserve.ts
// Safe lifecycle for org/role git worktrees: verify worktree .git pointers on
// disk before invoking git, detect gitlinks/nested .git, anchor every
// unreferenced reflog tip before removal, keep dirty/ignored/flagged/indeterminate
// trees, and allocate non-colliding paths on the next run.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { projectOrgsDir } from './types.js';
import {
  detectGitlinksOrNestedGit,
  findHiddenIndexFlagFiles,
  findUnreferencedTips,
  firstErrorLine,
  hardenedGitOut,
  parsePorcelainZ,
  REMOVE_TIMEOUT_MS,
  readWorktreeReflogCommits,
  safeRealpath,
  verifiedWorktreeGitDir,
} from './worktree-git.js';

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

function sanitizeRefPart(part: string): string {
  const cleaned = part.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'unknown';
}

function chooseRefName(
  repoRoot: string,
  orgName: string,
  roleId: string,
  runId: string,
  sha: string,
  index: number,
): string {
  const base = `refs/monomind/orgs/${sanitizeRefPart(orgName)}/${sanitizeRefPart(roleId)}/${sanitizeRefPart(runId)}`;
  const candidate = index === 0 ? base : `${base}-${sha.slice(0, 7)}`;
  try {
    const existing = hardenedGitOut(repoRoot, [
      'rev-parse',
      '--verify',
      '--quiet',
      candidate,
    ]).trim();
    if (!existing || existing === sha) return candidate;
  } catch {
    return candidate;
  }
  return `${base}-${sha.slice(0, 7)}`;
}

/** Verify worktree metadata on disk before any git call in `wtPath`, check for
 *  gitlinks/nested .git before any status call, anchor every unreferenced
 *  commit from logs/HEAD with a git ref, then remove `wtPath` ONLY when clean
 *  with no non-regenerated ignored files, hidden index flags, or in-progress
 *  git operations. Fail closed: any ambiguity keeps the tree. */
export function preserveAndRemoveWorktree(opts: {
  repoRoot: string;
  orgName: string;
  runId: string;
  roleId: string;
  wtPath: string;
}): WorktreeCleanupResult {
  const { repoRoot, orgName, runId, roleId, wtPath } = opts;
  if (!existsSync(wtPath)) return { action: 'absent', path: wtPath, roleId };

  const verified = verifiedWorktreeGitDir(repoRoot, wtPath);
  if (!verified.ok) {
    return {
      action: 'kept',
      path: wtPath,
      roleId,
      reason: 'state-unknown',
      detail: verified.detail,
    };
  }

  let headSha: string;
  try {
    const toplevel = hardenedGitOut(wtPath, ['rev-parse', '--show-toplevel']).trim();
    if (!toplevel || safeRealpath(toplevel) !== safeRealpath(wtPath)) {
      return {
        action: 'kept',
        path: wtPath,
        roleId,
        reason: 'state-unknown',
        detail: 'directory is not an active git worktree root',
      };
    }
    headSha = hardenedGitOut(wtPath, ['rev-parse', '--verify', 'HEAD']).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(headSha)) {
      return {
        action: 'kept',
        path: wtPath,
        roleId,
        reason: 'state-unknown',
        detail: 'could not resolve worktree HEAD',
      };
    }
  } catch (err) {
    return {
      action: 'kept',
      path: wtPath,
      roleId,
      reason: 'state-unknown',
      detail: firstErrorLine(err),
    };
  }

  // Before any status call: detect gitlinks (index + HEAD) and nested .git entries.
  const nested = detectGitlinksOrNestedGit(wtPath);
  if (nested.found) {
    return {
      action: 'kept',
      path: wtPath,
      roleId,
      headSha,
      reason: 'gitlink-or-nested-git',
      detail: nested.detail,
    };
  }

  // Anchor every unreferenced commit made in this worktree (from logs/HEAD + HEAD).
  const reflog = readWorktreeReflogCommits(verified.gitDir);
  if (!reflog.ok) {
    return {
      action: 'kept',
      path: wtPath,
      roleId,
      headSha,
      reason: 'state-unknown',
      detail: reflog.detail,
    };
  }
  const savedRefs: string[] = [];
  try {
    const tips = findUnreferencedTips(repoRoot, [headSha, ...reflog.shas]);
    for (let i = 0; i < tips.length; i++) {
      const tip = tips[i];
      const refName = chooseRefName(repoRoot, orgName, roleId, runId, tip, i);
      try {
        hardenedGitOut(repoRoot, ['update-ref', refName, tip]);
        savedRefs.push(refName);
      } catch (err) {
        return {
          action: 'kept',
          path: wtPath,
          roleId,
          headSha,
          ...(savedRefs.length ? { savedRef: savedRefs[0], savedRefs } : {}),
          reason: 'ref-write-failed',
          detail: firstErrorLine(err),
        };
      }
    }
  } catch (err) {
    return {
      action: 'kept',
      path: wtPath,
      roleId,
      headSha,
      reason: 'state-unknown',
      detail: firstErrorLine(err),
    };
  }
  const refFields = savedRefs.length ? { savedRef: savedRefs[0], savedRefs } : {};

  // Detect assume-unchanged / skip-worktree index flags, dirty files, ignored work, and in-progress ops.
  try {
    const flagged = findHiddenIndexFlagFiles(wtPath);
    if (flagged.length > 0) {
      return {
        action: 'kept',
        path: wtPath,
        roleId,
        headSha,
        ...refFields,
        reason: 'hidden-index-flags',
        flaggedFiles: flagged.slice(0, 5),
        detail: `${flagged.length} file(s) with assume-unchanged/skip-worktree`,
      };
    }
    const statusOut = hardenedGitOut(
      wtPath,
      [
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignored=matching',
        '--ignore-submodules=all',
      ],
      { disableFilters: true },
    );
    const { dirtyEntries, ignoredFiles } = parsePorcelainZ(statusOut);
    if (dirtyEntries > 0) {
      return {
        action: 'kept',
        path: wtPath,
        roleId,
        headSha,
        ...refFields,
        reason: 'dirty',
        dirtyEntries,
      };
    }
    if (ignoredFiles.length > 0) {
      return {
        action: 'kept',
        path: wtPath,
        roleId,
        headSha,
        ...refFields,
        reason: 'ignored-files',
        ignoredFiles: ignoredFiles.slice(0, 5),
        ignoredCount: ignoredFiles.length,
      };
    }
    for (const op of IN_PROGRESS_GIT_OPS) {
      if (existsSync(join(verified.gitDir, op))) {
        return {
          action: 'kept',
          path: wtPath,
          roleId,
          headSha,
          ...refFields,
          reason: 'in-progress-git-op',
          detail: op,
        };
      }
    }
  } catch (err) {
    return {
      action: 'kept',
      path: wtPath,
      roleId,
      headSha,
      ...refFields,
      reason: 'state-unknown',
      detail: firstErrorLine(err),
    };
  }

  // Verified clean (only regenerated ignored dirs, if any, remain). Remove safely.
  try {
    hardenedGitOut(repoRoot, ['worktree', 'remove', wtPath], { timeout: REMOVE_TIMEOUT_MS });
    return { action: 'removed', path: wtPath, roleId, headSha, ...refFields };
  } catch (err) {
    return {
      action: 'kept',
      path: wtPath,
      roleId,
      headSha,
      ...refFields,
      reason: 'remove-failed',
      detail: firstErrorLine(err),
    };
  }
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
    } else if (res.reason === 'ref-write-failed') {
      why = `could not write ref for unbranched commits (${res.detail ?? 'unknown'})`;
    } else if (res.reason === 'remove-failed') {
      why = `git worktree remove failed (${res.detail ?? 'unknown'})`;
    } else {
      why = `could not determine git state (${res.detail ?? 'unknown'})`;
    }
    out.keptMsg =
      `org ${orgName}: kept worktree for "${res.roleId}" at ${res.path} (${why}). ` +
      `Recover with: \`cd "${res.path}" && git status\` (inspect/commit or copy files); ` +
      `remove when done with: \`git worktree remove --force "${res.path}"\``;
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

/** Safely remove an org's subdirectory (e.g. `.monomind/orgs/<name>`): anchor
 *  unbranched commits and remove clean worktrees, keep any dirty/indeterminate
 *  worktrees intact, and remove only non-worktree entries when any tree is kept. */
export function cleanupOrgDirPreservingWorktrees(
  repoRoot: string,
  orgName: string,
  orgSubDir: string,
): { results: WorktreeCleanupResult[]; kept: WorktreeCleanupResult[] } {
  if (!existsSync(orgSubDir)) return { results: [], kept: [] };

  const results: WorktreeCleanupResult[] = [];
  const kept: WorktreeCleanupResult[] = [];
  const keptRealPaths = new Set<string>();
  for (const { path: wtPath, roleId } of discoverOrgWorktrees(repoRoot, orgSubDir)) {
    const res = preserveAndRemoveWorktree({
      repoRoot,
      orgName,
      runId: 'delete',
      roleId,
      wtPath,
    });
    results.push(res);
    if (res.action === 'kept') {
      kept.push(res);
      keptRealPaths.add(safeRealpath(res.path));
    }
  }

  if (kept.length === 0) {
    rmSync(orgSubDir, { recursive: true, force: true });
  } else {
    removeExceptKept(orgSubDir, keptRealPaths);
  }

  try {
    hardenedGitOut(repoRoot, ['worktree', 'prune']);
  } catch {
    /* best-effort */
  }

  return { results, kept };
}

function removeExceptKept(dir: string, keptRealPaths: Set<string>): void {
  const isKeptOrAncestor = (p: string): boolean => {
    const rp = safeRealpath(p);
    for (const kp of keptRealPaths) {
      if (rp === kp || kp.startsWith(rp.endsWith(sep) ? rp : `${rp}${sep}`)) return true;
    }
    return false;
  };
  try {
    for (const entry of readdirSync(dir)) {
      const child = join(dir, entry);
      const rp = safeRealpath(child);
      if (keptRealPaths.has(rp)) continue;
      if (isKeptOrAncestor(child)) {
        removeExceptKept(child, keptRealPaths);
      } else {
        rmSync(child, { recursive: true, force: true });
      }
    }
  } catch {
    /* best-effort */
  }
}
