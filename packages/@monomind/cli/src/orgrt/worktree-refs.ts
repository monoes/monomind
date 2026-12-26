// packages/@monomind/cli/src/orgrt/worktree-refs.ts
// Anchor every commit a linked worktree holds, before anything else is decided
// about it. Git is pointed at the worktree's admin directory inside the repo,
// so nothing in the tree itself is read and every ref storage format works.
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { firstErrorLine, hardenedGitOut, safeRealpath } from './worktree-git.js';

const MAX_REFLOG_BYTES = 64 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40,64}$/i;
const ZERO_SHA_RE = /^0+$/;

export interface SavedCommits {
  headSha?: string;
  savedRefs: string[];
  /** True when every commit found is reachable from a ref. */
  complete: boolean;
  reason?: 'state-unknown' | 'ref-write-failed';
  detail?: string;
  /** Every commit the tree was seen to hold; a change means it is still in use. */
  fingerprint: string;
}

export function sanitizeRefPart(part: string): string {
  const cleaned = part.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'unknown';
}

/** The admin directory (`<common>/worktrees/<x>`) whose back-pointer names
 *  `wtPath`, read from the repo side only. */
export function findAdminDir(repoRoot: string, wtPath: string): string | null {
  try {
    const common = hardenedGitOut(repoRoot, ['rev-parse', '--git-common-dir']).trim();
    const worktrees = join(resolve(repoRoot, common), 'worktrees');
    const wanted = safeRealpath(wtPath);
    for (const name of readdirSync(worktrees)) {
      const admin = join(worktrees, name);
      try {
        const pointer = join(admin, 'gitdir');
        if (!lstatSync(pointer).isFile()) continue;
        const back = resolve(admin, readFileSync(pointer, 'utf8').trim());
        if (safeRealpath(dirname(back)) === wanted) return admin;
      } catch {
        /* not an admin directory */
      }
    }
  } catch {
    /* not a repository, or no linked worktrees */
  }
  return null;
}

/** A linked worktree of this repository that lies inside `wtPath`, however
 *  deep: removing `wtPath` would take it along. */
export function findWorktreeInside(repoRoot: string, wtPath: string): string | null {
  const prefix = `${safeRealpath(wtPath)}${sep}`;
  const listed = hardenedGitOut(repoRoot, ['worktree', 'list', '--porcelain']).split('\n');
  for (const line of listed) {
    if (!line.startsWith('worktree ')) continue;
    const path = line.slice('worktree '.length).trim();
    if (existsSync(path) && safeRealpath(path).startsWith(prefix)) return path;
  }
  return null;
}

/** Why the files-format reflog cannot be trusted, or null. Reftable keeps no
 *  such file, so its absence only matters when git returns no entries. */
function reflogProblem(adminDir: string): string | null {
  const log = join(adminDir, 'logs', 'HEAD');
  try {
    const st = lstatSync(log);
    if (!st.isFile()) return 'worktree reflog logs/HEAD is not a regular file';
    if (st.size > MAX_REFLOG_BYTES) return 'worktree reflog is too large to read';
    accessSync(log, constants.R_OK);
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return `cannot read worktree reflog: ${firstErrorLine(err)}`;
  }
}

/** Tips among `candidates` that no ref under refs/ reaches. */
function findUnreferencedTips(repoRoot: string, candidates: string[]): string[] {
  const unique = [...new Set(candidates.filter((s) => SHA_RE.test(s) && !ZERO_SHA_RE.test(s)))];
  if (unique.length === 0) return [];
  const commits = hardenedGitOut(
    repoRoot,
    ['cat-file', '--batch-check=%(objecttype) %(objectname)'],
    { input: `${unique.join('\n')}\n` },
  )
    .split(/\r?\n/)
    .filter((line) => line.startsWith('commit '))
    .map((line) => line.slice('commit '.length).trim());
  if (commits.length === 0) return [];
  // Every persistent ref, not --all, which also names the linked worktrees'
  // detached HEADs that are about to be removed. Revisions go on stdin so a
  // long reflog cannot overflow the argument list.
  const lines = hardenedGitOut(
    repoRoot,
    ['rev-list', '--parents', '--stdin', '--not', '--glob=refs/*'],
    {
      input: `${commits.join('\n')}\n`,
    },
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split(' '));
  const parents = new Set(lines.flatMap((shas) => shas.slice(1)));
  return lines.map((shas) => shas[0]).filter((sha) => !parents.has(sha));
}

function refName(repoRoot: string, base: string, sha: string, index: number): string {
  const suffixed = `${base}-${sha.slice(0, 12)}`;
  if (index > 0) return suffixed;
  try {
    const existing = hardenedGitOut(repoRoot, ['rev-parse', '--verify', '--quiet', base]).trim();
    return existing === sha ? base : suffixed;
  } catch {
    return base;
  }
}

/** Save HEAD, the reflog and the per-worktree refs of the tree at `adminDir`
 *  under `refs/monomind/orgs/<org>/<role>/<run>`. Never throws; `complete` is
 *  false when anything could not be read or written. */
export function saveWorktreeCommits(opts: {
  repoRoot: string;
  adminDir: string;
  orgName: string;
  roleId: string;
  runId: string;
}): SavedCommits {
  const { repoRoot, adminDir } = opts;
  const at = (args: string[]): string =>
    hardenedGitOut(repoRoot, [`--git-dir=${adminDir}`, ...args]).trim();
  const out: SavedCommits = { savedRefs: [], complete: false, fingerprint: '' };
  let problem: string | null = null;
  const candidates: string[] = [];
  try {
    out.headSha = at(['rev-parse', '--verify', 'HEAD^{commit}']);
    candidates.push(out.headSha);
  } catch (err) {
    problem = `could not resolve worktree HEAD: ${firstErrorLine(err)}`;
  }
  let detached = true;
  try {
    detached = !at(['symbolic-ref', '-q', 'HEAD']);
  } catch {
    /* exit 1: detached */
  }
  try {
    const held = at([
      'for-each-ref',
      '--format=%(objectname)',
      'refs/worktree',
      'refs/bisect',
      'refs/rewritten',
    ]);
    candidates.push(...held.split(/\r?\n/).filter(Boolean));
  } catch (err) {
    problem ??= `could not read per-worktree refs: ${firstErrorLine(err)}`;
  }
  const unreadable = reflogProblem(adminDir);
  if (unreadable) {
    problem ??= unreadable;
  } else {
    try {
      const entries = at(['log', '-g', '--no-show-signature', '--format=%H', 'HEAD'])
        .split(/\r?\n/)
        .filter(Boolean);
      candidates.push(...entries);
      if (entries.length === 0 && detached) problem ??= 'no reflog for a detached HEAD';
    } catch (err) {
      problem ??= `could not read worktree reflog: ${firstErrorLine(err)}`;
    }
  }
  out.fingerprint = [...new Set(candidates)].sort().join(' ');

  const base = `refs/monomind/orgs/${sanitizeRefPart(opts.orgName)}/${sanitizeRefPart(opts.roleId)}/${sanitizeRefPart(opts.runId)}`;
  try {
    const tips = findUnreferencedTips(repoRoot, candidates);
    for (let i = 0; i < tips.length; i++) {
      const name = refName(repoRoot, base, tips[i], i);
      try {
        hardenedGitOut(repoRoot, ['update-ref', name, tips[i]]);
        out.savedRefs.push(name);
      } catch (err) {
        out.reason = 'ref-write-failed';
        out.detail = firstErrorLine(err);
        return out;
      }
    }
  } catch (err) {
    out.reason = 'state-unknown';
    out.detail = firstErrorLine(err);
    return out;
  }
  if (problem) {
    out.reason = 'state-unknown';
    out.detail = problem;
  } else {
    out.complete = true;
  }
  return out;
}
