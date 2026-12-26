// packages/@monomind/cli/src/orgrt/worktree-preserve.ts
// Safe lifecycle for org/role git worktrees: anchor unbranched commits with a
// git ref before removal, keep dirty or indeterminate trees on disk, allocate
// non-colliding paths when a prior tree was kept, and preserve trees on delete.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { projectOrgsDir } from './types.js';

const GIT_TIMEOUT_MS = 15_000;
const REMOVE_TIMEOUT_MS = 30_000;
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
  'dirty' | 'in-progress-git-op' | 'state-unknown' | 'ref-write-failed' | 'remove-failed';

export interface WorktreeCleanupResult {
  action: 'absent' | 'removed' | 'kept';
  path: string;
  roleId: string;
  headSha?: string;
  savedRef?: string;
  reason?: WorktreeKeepReason;
  detail?: string;
  dirtyEntries?: number;
}

export interface WorktreeAllocationResult {
  path: string;
  previous?: WorktreeCleanupResult;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function sanitizeRefPart(part: string): string {
  const cleaned = part.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'unknown';
}

function firstErrorLine(err: unknown): string {
  const stderr = (err as { stderr?: string } | null)?.stderr?.trim();
  const msg = stderr || (err instanceof Error ? err.message : String(err));
  return msg.split('\n')[0] || 'unknown error';
}

function gitOut(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function chooseRefName(
  repoRoot: string,
  orgName: string,
  roleId: string,
  runId: string,
  headSha: string,
): string {
  const base = `refs/monomind/orgs/${sanitizeRefPart(orgName)}/${sanitizeRefPart(roleId)}/${sanitizeRefPart(runId)}`;
  try {
    const existing = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', base]).trim();
    if (!existing || existing === headSha) return base;
  } catch {
    return base;
  }
  return `${base}-${headSha.slice(0, 7)}`;
}

/** Anchor any unbranched HEAD commit with a git ref, then remove `wtPath` ONLY
 *  if its git state can be determined AND it has no uncommitted/untracked work
 *  or in-progress git operation. Fail closed: any ambiguity keeps the tree. */
export function preserveAndRemoveWorktree(opts: {
  repoRoot: string;
  orgName: string;
  runId: string;
  roleId: string;
  wtPath: string;
}): WorktreeCleanupResult {
  const { repoRoot, orgName, runId, roleId, wtPath } = opts;
  if (!existsSync(wtPath)) return { action: 'absent', path: wtPath, roleId };

  // Guard against git walking up to repoRoot when wtPath/.git is missing or broken.
  if (!existsSync(join(wtPath, '.git'))) {
    return {
      action: 'kept',
      path: wtPath,
      roleId,
      reason: 'state-unknown',
      detail: 'missing .git pointer in worktree',
    };
  }

  let toplevel: string;
  let headSha: string;
  try {
    toplevel = gitOut(wtPath, ['rev-parse', '--show-toplevel']).trim();
    if (!toplevel || safeRealpath(toplevel) !== safeRealpath(wtPath)) {
      return {
        action: 'kept',
        path: wtPath,
        roleId,
        reason: 'state-unknown',
        detail: 'directory is not an active git worktree root',
      };
    }
    headSha = gitOut(wtPath, ['rev-parse', '--verify', 'HEAD']).trim();
    if (!/^[0-9a-f]{40,}$/i.test(headSha)) {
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

  // Write a ref for commits not reachable from any local branch BEFORE removing.
  let savedRef: string | undefined;
  try {
    const branches = gitOut(repoRoot, [
      'for-each-ref',
      '--contains',
      headSha,
      '--format=%(refname)',
      'refs/heads',
    ]).trim();
    if (!branches) {
      const refName = chooseRefName(repoRoot, orgName, roleId, runId, headSha);
      try {
        gitOut(repoRoot, ['update-ref', refName, headSha]);
        savedRef = refName;
      } catch (err) {
        return {
          action: 'kept',
          path: wtPath,
          roleId,
          headSha,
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

  // Check uncommitted / untracked work and in-progress git operations.
  try {
    const statusOut = gitOut(wtPath, [
      'status',
      '--porcelain=v1',
      '--untracked-files=all',
      '--ignored=no',
    ]);
    const dirtyLines = statusOut.split('\n').filter((line) => line.length > 0);
    if (dirtyLines.length > 0) {
      return {
        action: 'kept',
        path: wtPath,
        roleId,
        headSha,
        savedRef,
        reason: 'dirty',
        dirtyEntries: dirtyLines.length,
      };
    }
    const rawGitDir = gitOut(wtPath, ['rev-parse', '--git-dir']).trim();
    const gitDir = resolve(wtPath, rawGitDir);
    for (const op of IN_PROGRESS_GIT_OPS) {
      if (existsSync(join(gitDir, op))) {
        return {
          action: 'kept',
          path: wtPath,
          roleId,
          headSha,
          savedRef,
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
      savedRef,
      reason: 'state-unknown',
      detail: firstErrorLine(err),
    };
  }

  // Verified clean and any unbranched commits anchored — remove without --force.
  try {
    gitOut(repoRoot, ['worktree', 'remove', wtPath], REMOVE_TIMEOUT_MS);
    return { action: 'removed', path: wtPath, roleId, headSha, savedRef };
  } catch (err) {
    return {
      action: 'kept',
      path: wtPath,
      roleId,
      headSha,
      savedRef,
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
  if (res.savedRef) {
    const shortSha = res.headSha ? ` (${res.headSha.slice(0, 12)})` : '';
    const branch = `recover-${sanitizeRefPart(res.roleId)}`;
    out.refMsg =
      `org ${orgName}: saved unbranched commits from "${res.roleId}" worktree to ${res.savedRef}${shortSha}` +
      ` — inspect: \`git log ${res.savedRef}\`, recover: \`git checkout -b ${branch} ${res.savedRef}\`, drop: \`git update-ref -d ${res.savedRef}\``;
  }
  if (res.action === 'kept') {
    const why =
      res.reason === 'dirty'
        ? `${res.dirtyEntries ?? 'uncommitted/untracked'} uncommitted or untracked change(s)`
        : res.reason === 'in-progress-git-op'
          ? `in-progress git operation (${res.detail ?? 'unknown'})`
          : res.reason === 'ref-write-failed'
            ? `could not write ref for unbranched commits (${res.detail ?? 'unknown'})`
            : res.reason === 'remove-failed'
              ? `git worktree remove failed (${res.detail ?? 'unknown'})`
              : `could not determine git state (${res.detail ?? 'unknown'})`;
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

  execFileSync('git', ['worktree', 'add', target, 'HEAD', '--detach'], {
    cwd: repoRoot,
    stdio: 'ignore',
    timeout: REMOVE_TIMEOUT_MS,
  });
  return { path: target, previous };
}

function listLinkedWorktreesUnder(repoRoot: string, dir: string): string[] {
  const resolvedDir = safeRealpath(dir);
  const prefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`;
  const found: string[] = [];
  try {
    const out = gitOut(repoRoot, ['worktree', 'list', '--porcelain']);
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

function roleLabelFromWorktreeName(entry: string): string {
  if (entry === 'worktree') return 'shared';
  if (entry.startsWith('worktree-')) return entry.slice('worktree-'.length) || 'role';
  return entry;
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

  const results: WorktreeCleanupResult[] = [];
  const kept: WorktreeCleanupResult[] = [];
  const keptRealPaths = new Set<string>();
  for (const { path: wtPath, roleId } of candidates.values()) {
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
    execFileSync('git', ['worktree', 'prune'], {
      cwd: repoRoot,
      stdio: 'ignore',
      timeout: GIT_TIMEOUT_MS,
    });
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
