// packages/@monomind/cli/src/orgrt/worktree-accept.ts
// Which directories the runtime may treat as a role tree, and which of those a
// live run still holds. Anything else is left untouched.
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { processStartId, recordedPidLiveness } from './run-liveness.js';
import { projectOrgsDir } from './types.js';
import { findAdminDir } from './worktree-refs.js';

/** `worktree`, `worktree-<role>` and their run-suffixed siblings. */
const ROLE_TREE_NAME = /^worktree(-[^\\/]+)?$/;
const OWNER_FILE = 'monomind-owner.json';

export const isRoleTreeName = (name: string): boolean => ROLE_TREE_NAME.test(name);

/** On-disk spelling of `path` when it is a real directory, else null. */
function realDir(path: string): string | null {
  try {
    return lstatSync(path).isDirectory() ? realpathSync.native(path) : null;
  } catch {
    return null;
  }
}

export type Accepted = { ok: true; adminDir: string } | { ok: false; why: string };

/** A role tree is a real directory that is a direct child of `orgs/<org>` (or
 *  of `workDir`, a real directory directly in it), named like the ones the
 *  runtime creates, and listed by git at that path. */
export function acceptTree(
  repoRoot: string,
  orgName: string,
  wtPath: string,
  workDir?: string,
): Accepted {
  const orgsDir = projectOrgsDir(repoRoot);
  const org = realDir(join(orgsDir, orgName));
  let parent = org;
  if (!org || dirname(org) !== realpathSync.native(orgsDir)) {
    return { ok: false, why: 'the org directory is not a real directory under orgs/' };
  }
  if (workDir) {
    parent = realDir(workDir);
    if (!parent || dirname(parent) !== org) return { ok: false, why: 'not a real work directory' };
  }
  const self = realDir(wtPath);
  if (!self) return { ok: false, why: 'not a real directory' };
  if (dirname(self) !== parent)
    return { ok: false, why: 'not a direct child of the org directory' };
  if (!workDir && !isRoleTreeName(basename(self)))
    return { ok: false, why: 'not a role tree name' };
  const adminDir = findAdminDir(repoRoot, self);
  return adminDir ? { ok: true, adminDir } : { ok: false, why: 'git lists no worktree here' };
}

// Runs this process currently holds, with the markers it wrote for each; a
// marker naming our pid is live only then.
const held = new Map<string, Set<string>>();
const heldKey = (repoRoot: string, orgName: string, runId: string): string =>
  `${realDir(repoRoot) ?? repoRoot}\0${orgName}\0${runId}`;

/** Record, inside git's admin directory, that this process's run uses the tree. */
export function claimTree(repoRoot: string, wtPath: string, orgName: string, runId: string): void {
  const key = heldKey(repoRoot, orgName, runId);
  const markers = held.get(key) ?? new Set<string>();
  held.set(key, markers);
  const adminDir = findAdminDir(repoRoot, wtPath);
  if (!adminDir) return;
  try {
    const owner = {
      org: orgName,
      run: runId,
      pid: process.pid,
      pidStart: processStartId(process.pid),
    };
    const marker = join(adminDir, OWNER_FILE);
    writeFileSync(marker, JSON.stringify(owner), { mode: 0o600 });
    markers.add(marker);
  } catch {
    /* without a marker, runtime.json still guards against another process */
  }
}

/** The run's sessions have all ended. Its markers are rewritten, so that other
 *  processes see it too while this one lives on. */
export function releaseRunClaim(repoRoot: string, orgName: string, runId: string): void {
  const key = heldKey(repoRoot, orgName, runId);
  for (const marker of held.get(key) ?? []) {
    const owner = readRecord(marker);
    if (owner?.pid !== process.pid || owner.run !== runId) continue;
    try {
      writeFileSync(marker, JSON.stringify({ ...owner, released: true }), { mode: 0o600 });
    } catch {
      /* the marker went with its tree, or still names this process */
    }
  }
  held.delete(key);
}

function readRecord(path: string): Record<string, unknown> | null {
  try {
    if (!lstatSync(path).isFile()) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Whether a run other than `ownRun` still holds the tree. */
export function heldByLiveRun(
  repoRoot: string,
  orgName: string,
  adminDir: string,
  ownRun?: string,
): boolean {
  const owner = readRecord(join(adminDir, OWNER_FILE));
  if (owner) {
    if (owner.released === true) return false;
    if (owner.pid === process.pid) {
      const run = String(owner.run);
      return run !== ownRun && held.has(heldKey(repoRoot, String(owner.org), run));
    }
    return recordedPidLiveness(owner.pid, owner.pidStart) === 'alive';
  }
  // A tree with no marker: believe the org's own run record.
  const rt = readRecord(join(projectOrgsDir(repoRoot), orgName, 'runtime.json'));
  return (
    rt?.status === 'running' &&
    rt.pid !== process.pid &&
    recordedPidLiveness(rt.pid, rt.pidStart) === 'alive'
  );
}
