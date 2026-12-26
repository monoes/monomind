// packages/@monomind/cli/src/orgrt/org-dir-delete.ts
// Deleting an org's subdirectory, for the CLI and the dashboard: preserve its
// role worktrees first, then remove the rest without ever following a link or
// leaving `orgs/<org>`.
import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { ORG_NAME_RE } from './types.js';
import { isRoleTreeName } from './worktree-accept.js';
import { firstErrorLine, hardenedGitOut } from './worktree-git.js';
import {
  discoverOrgWorktrees,
  preserveAndRemoveWorktree,
  roleLabelFromWorktreeName,
  type WorktreeCleanupResult,
} from './worktree-preserve.js';

export interface OrgDirRefusal {
  path: string;
  reason: string;
}

export interface OrgDirCleanupResult {
  results: WorktreeCleanupResult[];
  kept: WorktreeCleanupResult[];
  refused: OrgDirRefusal[];
}

/** On-disk spelling of an existing path (the native call also fixes case). */
function real(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

const within = (parent: string, child: string): boolean => child.startsWith(`${parent}${sep}`);

/** Why `orgSubDir` must not be touched, or null when it is a real
 *  `orgs/<orgName>` directory. */
function refusal(orgName: string, orgSubDir: string): string | null {
  if (!ORG_NAME_RE.test(orgName) || basename(orgSubDir) !== orgName) return 'not orgs/<org>';
  if (basename(dirname(orgSubDir)) !== 'orgs') return 'not orgs/<org>';
  const st = lstatSync(orgSubDir);
  if (!st.isDirectory()) return st.isSymbolicLink() ? 'is a link' : 'is not a directory';
  const parent = real(dirname(orgSubDir));
  const self = real(orgSubDir);
  if (!parent || !self || dirname(self) !== parent) return 'resolves outside orgs/';
  return null;
}

/** Real paths of the linked worktrees git lists; null when git cannot say. */
function listedWorktrees(repoRoot: string): string[] | null {
  try {
    return hardenedGitOut(repoRoot, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => real(line.slice('worktree '.length).trim()))
      .filter((path): path is string => path !== null);
  } catch (err) {
    return /not a git repository/i.test(firstErrorLine(err)) ? [] : null;
  }
}

/** Remove `path`, which must lie strictly inside `root` (a real path). A link
 *  is unlinked, never entered. */
function removeInside(root: string, path: string, refused: OrgDirRefusal[]): void {
  try {
    const st = lstatSync(path);
    const parent = real(dirname(path));
    if (!parent || (parent !== root && !within(root, parent))) {
      refused.push({ path, reason: 'resolves outside the org directory' });
      return;
    }
    if (st.isDirectory()) {
      const self = real(path);
      if (!self || !within(root, self)) {
        refused.push({ path, reason: 'resolves outside the org directory' });
        return;
      }
      const before = refused.length;
      for (const name of readdirSync(path)) removeInside(root, join(path, name), refused);
      if (refused.length === before) rmdirSync(path);
    } else {
      try {
        unlinkSync(path);
      } catch (err) {
        // A Windows directory junction: rmdir removes the junction, not its target.
        if (!st.isSymbolicLink()) throw err;
        rmdirSync(path);
      }
    }
  } catch (err) {
    refused.push({ path, reason: firstErrorLine(err) });
  }
}

/** Delete `orgSubDir` (`…/orgs/<orgName>`): remove clean role worktrees after
 *  anchoring their commits, then everything else. When any tree is kept, only
 *  direct children that are not a kept tree and contain none are removed. */
export function cleanupOrgDirPreservingWorktrees(
  repoRoot: string,
  orgName: string,
  orgSubDir: string,
): OrgDirCleanupResult {
  const out: OrgDirCleanupResult = { results: [], kept: [], refused: [] };
  try {
    const why = refusal(orgName, orgSubDir);
    if (why) {
      out.refused.push({ path: orgSubDir, reason: why });
      return out;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      out.refused.push({ path: orgSubDir, reason: firstErrorLine(err) });
    }
    return out;
  }
  const root = real(orgSubDir) as string;

  for (const { path: wtPath, roleId } of discoverOrgWorktrees(orgSubDir)) {
    const res = preserveAndRemoveWorktree({
      repoRoot,
      orgName,
      runId: 'delete',
      roleId,
      wtPath,
    });
    out.results.push(res);
    if (res.action === 'kept') out.kept.push(res);
  }

  // What must survive: the kept trees, every worktree git still lists here, and
  // real directories named like a role tree that are still present.
  const listed = listedWorktrees(repoRoot);
  const protectedPaths = new Set<string>();
  for (const res of out.kept) protectedPaths.add(real(res.path) ?? res.path);
  const keep = (path: string, detail: string): void => {
    if ([...protectedPaths].some((p) => p === path || within(path, p))) return;
    protectedPaths.add(path);
    const res: WorktreeCleanupResult = {
      action: 'kept',
      path,
      roleId: roleLabelFromWorktreeName(basename(path)),
      reason: 'state-unknown',
      detail,
    };
    out.results.push(res);
    out.kept.push(res);
  };
  for (const tree of listed ?? []) {
    if (tree === root || within(root, tree)) keep(tree, 'linked worktree that was not inspected');
  }
  let children: string[] = [];
  try {
    children = readdirSync(orgSubDir);
  } catch (err) {
    out.refused.push({ path: orgSubDir, reason: firstErrorLine(err) });
    return out;
  }
  for (const name of children) {
    const child = join(orgSubDir, name);
    try {
      if (!lstatSync(child).isDirectory()) continue;
    } catch {
      continue;
    }
    if (listed === null) keep(join(root, name), 'git cannot list worktrees');
    else if (isRoleTreeName(name)) {
      keep(join(root, name), 'named like a role worktree but git does not list it');
    }
  }

  if (!protectedPaths.has(root)) {
    for (const name of children) {
      const child = join(orgSubDir, name);
      const self = join(root, name);
      const holdsKept = [...protectedPaths].some((p) => p === self || within(self, p));
      if (!holdsKept) removeInside(root, child, out.refused);
    }
    if (protectedPaths.size === 0 && out.refused.length === 0) {
      try {
        rmdirSync(orgSubDir);
      } catch (err) {
        out.refused.push({ path: orgSubDir, reason: firstErrorLine(err) });
      }
    }
  }

  try {
    hardenedGitOut(repoRoot, ['worktree', 'prune']);
  } catch {
    /* best-effort */
  }
  return out;
}
