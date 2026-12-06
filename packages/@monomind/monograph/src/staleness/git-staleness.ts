import { execFile, execFileSync } from 'node:child_process';
import { liveBuildLockHolder } from '../pipeline/build-lock.js';
import { readManifest } from '../pipeline/manifest.js';
import { missingSourceWarnings } from '../pipeline/parse-warnings.js';
import type { MonographDb } from '../storage/db.js';
import { readRefreshFailure } from './refresh-status.js';
import {
  BUILD_WORKTREE_KEY,
  DIRTY_PATH_ARGS,
  DIRTY_PATH_MAX_OUTPUT,
  dirtyPathsFrom,
  parseBuildWorktree,
  unreflectedPaths,
} from './worktree-state.js';

/**
 * Explicit index freshness. A boolean cannot distinguish "proven up to date"
 * from "we could not check", and reporting the latter as the former is how a
 * confident-but-baseless "fresh" answer reaches a caller.
 *
 * - `fresh`    — index matches HEAD and the content it was built from. Recovered
 *                syntax errors and files over the size limit are listed in the
 *                report but do not change this.
 * - `stale`    — index is behind HEAD, or files differ from what it was built
 *                from (edited, reverted, stashed, added or removed since).
 * - `building` — a build lock is held by a live process right now.
 * - `partial`  — index matches HEAD but source is missing from it (a grammar
 *                failed to load, a source file could not be read or parsed), or
 *                the last refresh recorded an error.
 * - `unknown`  — freshness could not be determined (git unavailable, no
 *                recorded revision, or the dirty-worktree probe failed).
 */
export type IndexFreshnessState = 'fresh' | 'stale' | 'building' | 'partial' | 'unknown';

/** Cap on the path samples carried in the report; the counts keep the true totals. */
const PATH_CAP = 50;

export interface StalenessReport {
  /**
   * Commit-divergence only: true when the indexed commit is known to differ
   * from HEAD (or no commit was recorded). Deliberately unchanged — the
   * pipeline's skip-when-fresh guard reads it together with `currentCommit`.
   * It is NOT a freshness verdict: a clean-commit / dirty-worktree index has
   * `isStale: false` and `state: 'stale'`. New callers should read `state`.
   */
  isStale: boolean;
  /** Timestamp of the last build, from `index_meta.indexed_at`. */
  indexedAt: string | null;
  /** Short (7-char) SHA of the indexed revision. */
  indexedCommit: string | null;
  /** Short (7-char) SHA of current HEAD. */
  currentCommit: string | null;
  changedSince: string[];
  staleSince: string | null;

  /** Explicit freshness state — prefer this over `isStale`. */
  state: IndexFreshnessState;
  /** One sentence explaining why `state` has this value; safe to show a user. */
  reason: string;
  /** Full SHA of the revision the index was built from, null when unrecorded. */
  indexedRevision: string | null;
  /** Source scope the index was built with (e.g. 'code-only'), null when unrecorded. */
  sourceScope: string | null;
  /** true/false when git could be consulted, null when the probe failed. */
  dirtyWorktree: boolean | null;
  /** Sample of uncommitted paths, capped at {@link PATH_CAP}. */
  dirtyPaths: string[];
  /** True number of uncommitted paths, null when undetermined. */
  dirtyFileCount: number | null;
  /** Sample of paths whose content is not what the graph was built from, capped too. */
  unreflectedPaths: string[];
  /** True number of those paths, null when undetermined. */
  unreflectedFileCount: number | null;
  /** Parser warnings recorded by the last build (a sample), null when none recorded. */
  parserWarnings: string[] | null;
  /** True number of those warnings, null when none recorded. */
  parserWarningCount: number | null;
  /** The warnings that left source out of the graph (a sample). */
  missingSources: string[];
  /** True number of those. */
  missingSourceCount: number;
  /** Error of a refresh attempted since the last successful build, null when none. */
  lastRefreshError: string | null;
  /** A build lock is currently held by a live process. */
  buildInProgress: boolean;
  /** True whenever `state !== 'fresh'`: graph answers may be incomplete. */
  mayBeIncomplete: boolean;
}

function readMeta(db: MonographDb): Map<string, string> {
  try {
    const rows = db.prepare('SELECT key, value FROM index_meta').all() as {
      key: string;
      value: string;
    }[];
    return new Map(rows.map((r) => [r.key, r.value]));
  } catch {
    return new Map();
  }
}

/** Accepts either a JSON array or a newline-separated list; null when empty. */
function parseWarnings(raw: string | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const items = parsed.map(String).filter(Boolean);
      return items.length > 0 ? items : null;
    }
  } catch {
    /* not JSON — fall through to line parsing */
  }
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines : null;
}

interface Problems {
  warnings: string[] | null;
  warningCount: number | null;
  missing: { count: number; sample: string[] };
  refreshError: string | null;
}

/** What is known to be wrong with the index, wherever it was recorded. */
function recordedProblems(db: MonographDb, meta: Map<string, string>): Problems {
  const listed = parseWarnings(meta.get('parser_warnings') ?? meta.get('parse_errors'));
  const manifest = listed ? null : readManifest(db)?.parseWarnings;
  const warnings = listed ?? (manifest?.count ? manifest.sample : null);
  const lost = missingSourceWarnings(warnings ?? []);
  // A manifest from before they were listed apart: judge by the warnings it names.
  const missing = manifest?.missing ?? { count: lost.length, sample: lost };
  const dbPath = typeof db.name === 'string' && db.name !== ':memory:' ? db.name : '';
  return {
    warnings,
    warningCount: listed?.length ?? (manifest?.count || null),
    missing,
    refreshError:
      meta.get('last_refresh_error') ??
      (dbPath ? readRefreshFailure(dbPath, meta.get('indexed_at')) : null),
  };
}

/**
 * The pipeline serializes builds with a `<dbPath>.build-lock` file holding the
 * builder's pid. A live holder means a rebuild is under way right now, which is
 * a different answer than "stale" for a caller deciding whether to wait.
 */
function isBuildInProgress(db: MonographDb): boolean {
  const dbPath = typeof db.name === 'string' ? db.name : '';
  if (!dbPath || dbPath === ':memory:') return false;
  return liveBuildLockHolder(dbPath) !== null;
}

interface DirtyWorktree {
  dirty: boolean | null;
  paths: string[];
  count: number | null;
  /** Paths that differ from the build, null when undetermined. */
  unreflected: string[] | null;
}

const UNDETERMINED: DirtyWorktree = { dirty: null, paths: [], count: null, unreflected: null };

/**
 * Commit comparison alone cannot see uncommitted work, which is exactly the
 * code an agent is most likely to ask about, nor whether the graph read it.
 */
function checkDirtyWorktree(
  repoPath: string,
  meta: Map<string, string>,
  prefix: GitOutput,
  status: GitOutput,
): DirtyWorktree {
  if (prefix === null || status === null) return UNDETERMINED;
  const paths = dirtyPathsFrom(prefix, status);
  const built = parseBuildWorktree(meta.get(BUILD_WORKTREE_KEY));
  return {
    dirty: paths.length > 0,
    paths: paths.slice(0, PATH_CAP),
    count: paths.length,
    unreflected: unreflectedPaths(repoPath, built, paths),
  };
}

interface ReportParts {
  isStale: boolean;
  indexedCommit: string | null;
  currentCommit: string | null;
  changedSince: string[];
  staleSince: string | null;
  state: IndexFreshnessState;
  reason: string;
  indexedRevision: string | null;
  dirty: DirtyWorktree;
}

function buildReport(
  meta: Map<string, string>,
  problems: Problems,
  parts: ReportParts,
): StalenessReport {
  return {
    isStale: parts.isStale,
    indexedAt: meta.get('indexed_at') ?? null,
    indexedCommit: parts.indexedCommit,
    currentCommit: parts.currentCommit,
    changedSince: parts.changedSince,
    staleSince: parts.staleSince,
    state: parts.state,
    reason: parts.reason,
    indexedRevision: parts.indexedRevision,
    sourceScope: meta.get('source_scope') ?? meta.get('scope') ?? null,
    dirtyWorktree: parts.dirty.dirty,
    dirtyPaths: parts.dirty.paths,
    dirtyFileCount: parts.dirty.count,
    unreflectedPaths: parts.dirty.unreflected?.slice(0, PATH_CAP) ?? [],
    unreflectedFileCount: parts.dirty.unreflected?.length ?? null,
    parserWarnings: problems.warnings,
    parserWarningCount: problems.warningCount,
    missingSources: problems.missing.sample,
    missingSourceCount: problems.missing.count,
    lastRefreshError: problems.refreshError,
    buildInProgress: parts.state === 'building',
    mayBeIncomplete: parts.state !== 'fresh',
  };
}

/**
 * State for an index whose recorded commit equals HEAD. Matching commits are
 * necessary but not sufficient for "fresh": files may differ from what was
 * indexed, the probe may have failed, source may be missing from the graph, or
 * a later refresh may have failed.
 */
function stateForMatchingCommit(
  problems: Problems,
  dirty: DirtyWorktree,
): { state: IndexFreshnessState; reason: string } {
  if (dirty.unreflected === null) {
    return {
      state: 'unknown',
      reason:
        'Index matches HEAD, but the working tree could not be checked for uncommitted edits.',
    };
  }
  if (dirty.unreflected.length > 0) {
    return {
      state: 'stale',
      reason: `Index matches HEAD but ${dirty.unreflected.length} path(s) differ from what it was built from.`,
    };
  }
  if (problems.refreshError) {
    return {
      state: 'partial',
      reason: `Index matches HEAD but the last refresh reported an error: ${problems.refreshError}`,
    };
  }
  const { count, sample } = problems.missing;
  if (count > 0) {
    return {
      state: 'partial',
      reason: `Index matches HEAD but ${count} source file(s) are missing from it (e.g. ${sample[0]}).`,
    };
  }
  const holds = dirty.count
    ? `holds the content of the ${dirty.count} uncommitted path(s)`
    : 'the working tree is clean';
  const warned = problems.warningCount
    ? ` The build recorded ${problems.warningCount} parser warning(s): symbols in those files may be missing.`
    : '';
  return { state: 'fresh', reason: `Index matches HEAD and ${holds}.${warned}` };
}

/** One git invocation the check needs, run in the repository. */
interface GitCall {
  args: string[];
  maxBuffer?: number;
}

/** What git printed, or null when it failed (not a repository, no git, a bad revision). */
type GitOutput = string | null;

/** Node's own output limit for these calls, made explicit: `execFile` treats undefined as none. */
const DEFAULT_MAX_OUTPUT = 1024 * 1024;

function gitOptions(cwd: string, call: GitCall) {
  return {
    cwd,
    encoding: 'utf8' as const,
    maxBuffer: call.maxBuffer ?? DEFAULT_MAX_OUTPUT,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, // #681: never take .git/index.lock
  };
}

function gitSync(cwd: string, call: GitCall): GitOutput {
  try {
    // #371: keep git's own error (unborn HEAD, not a repo) off the console.
    return execFileSync('git', call.args, { ...gitOptions(cwd, call), stdio: 'pipe' });
  } catch {
    return null;
  }
}

function gitAsync(cwd: string, call: GitCall): Promise<GitOutput> {
  return new Promise((done) => {
    try {
      execFile('git', call.args, gitOptions(cwd, call), (error, stdout) =>
        done(error ? null : stdout),
      );
    } catch {
      done(null); // spawn refused outright, e.g. a cwd that is not a directory
    }
  });
}

/**
 * The check, as the git calls it needs in rounds: each `yield` hands over calls
 * that may run together and receives their outputs in order. Everything read
 * from `db` is read before the first round.
 */
function* stalenessSteps(
  db: MonographDb,
  repoPath: string,
  options: { holdsBuildLock?: boolean },
): Generator<GitCall[], StalenessReport, GitOutput[]> {
  const meta = readMeta(db);
  const problems = recordedProblems(db, meta);
  const indexedCommitFull = meta.get('last_commit_hash') ?? null;
  const indexedCommitShort = indexedCommitFull ? indexedCommitFull.slice(0, 7) : null;
  const building = !options.holdsBuildLock && isBuildInProgress(db);

  // 1. Current HEAD (full SHA — `--short` output length varies by repo size),
  //    and the uncommitted paths alongside it.
  const [head, prefix, status] = yield [
    { args: ['rev-parse', 'HEAD'] },
    { args: [...DIRTY_PATH_ARGS.prefix], maxBuffer: DIRTY_PATH_MAX_OUTPUT },
    { args: [...DIRTY_PATH_ARGS.status], maxBuffer: DIRTY_PATH_MAX_OUTPUT },
  ];
  if (head === null) {
    // Not a git repo, no git binary, or a broken checkout. Nothing is known
    // about freshness here — `unknown`, never `fresh`.
    return buildReport(meta, problems, {
      isStale: false,
      indexedCommit: null,
      currentCommit: null,
      changedSince: [],
      staleSince: null,
      state: building ? 'building' : 'unknown',
      reason: building
        ? 'A build is currently running; git is unavailable so freshness cannot be checked.'
        : 'Git is unavailable in this directory, so index freshness cannot be determined. Treat graph results as possibly incomplete.',
      indexedRevision: indexedCommitFull,
      dirty: UNDETERMINED,
    });
  }

  const currentCommit = head.trim();
  const currentCommitShort = currentCommit.slice(0, 7);
  const dirty = checkDirtyWorktree(repoPath, meta, prefix, status);

  // 2. Commits match → freshness still depends on the files and recorded problems.
  if (indexedCommitShort === currentCommitShort) {
    const { state, reason } = stateForMatchingCommit(problems, dirty);
    return buildReport(meta, problems, {
      isStale: false,
      indexedCommit: indexedCommitShort,
      currentCommit: currentCommitShort,
      changedSince: [],
      staleSince: null,
      state: building ? 'building' : state,
      reason: building ? 'A build is currently running.' : reason,
      indexedRevision: indexedCommitFull,
      dirty,
    });
  }

  // 3. No recorded revision → staleness is unknown, not merely "stale".
  //    `isStale` stays true so the rebuild guard keeps its conservative behavior.
  if (!indexedCommitFull) {
    return buildReport(meta, problems, {
      isStale: true,
      indexedCommit: null,
      currentCommit: currentCommitShort,
      changedSince: [],
      staleSince: null,
      state: building ? 'building' : 'unknown',
      reason: building
        ? 'A build is currently running; no indexed revision has been recorded yet.'
        : 'No indexed revision was recorded, so the index cannot be compared against HEAD.',
      indexedRevision: null,
      dirty,
    });
  }

  // Guard: indexedCommitFull is read from SQLite — validate before handing it to git
  if (!/^[0-9a-f]{7,40}$/i.test(indexedCommitFull)) {
    return buildReport(meta, problems, {
      isStale: true,
      indexedCommit: indexedCommitShort,
      currentCommit: currentCommitShort,
      changedSince: [],
      staleSince: null,
      state: building ? 'building' : 'unknown',
      reason:
        'The recorded index revision is not a valid commit SHA, so freshness cannot be determined. Re-run the build.',
      indexedRevision: indexedCommitFull,
      dirty,
    });
  }

  // 4. Changed files between indexed commit and HEAD, and 5. when HEAD first
  //    diverged from it (the first commit after the indexed one).
  const range = `${indexedCommitFull}..HEAD`;
  const [diff, firstCommit] = yield [
    { args: ['diff', '--name-only', range] },
    { args: ['log', '--format=%ai', range, '--reverse', '--max-count=1'] },
  ];
  const changedSince = diff === null ? [] : diff.trim().split('\n').filter(Boolean);
  const staleSince = firstCommit?.trim() || null;

  const dirtyNote = dirty.dirty ? ` ${dirty.count} path(s) also have uncommitted changes.` : '';
  return buildReport(meta, problems, {
    isStale: true,
    indexedCommit: indexedCommitShort,
    currentCommit: currentCommitShort,
    changedSince,
    staleSince,
    state: building ? 'building' : 'stale',
    reason: building
      ? 'A build is currently running.'
      : `Index was built at ${indexedCommitShort} but HEAD is ${currentCommitShort}; ${changedSince.length} file(s) changed since.${dirtyNote}`,
    indexedRevision: indexedCommitFull,
    dirty,
  });
}

/**
 * How fresh the index in `db` is for the checkout at `repoPath`. Runs git
 * synchronously; a server answering other calls meanwhile wants
 * {@link checkStalenessAsync}.
 */
export function checkStaleness(
  db: MonographDb,
  repoPath: string,
  /** `holdsBuildLock`: the caller is the build, so the lock is its own (#912). */
  options: { holdsBuildLock?: boolean } = {},
): StalenessReport {
  const steps = stalenessSteps(db, repoPath, options);
  let step = steps.next();
  while (!step.done) step = steps.next(step.value.map((call) => gitSync(repoPath, call)));
  return step.value;
}

/**
 * {@link checkStaleness} with git run asynchronously, the calls of a round in
 * parallel, so the event loop is free meanwhile (#880). `db` is read before the
 * returned promise exists: the caller may close it right away.
 */
export async function checkStalenessAsync(
  db: MonographDb,
  repoPath: string,
  options: { holdsBuildLock?: boolean } = {},
): Promise<StalenessReport> {
  const steps = stalenessSteps(db, repoPath, options);
  let step = steps.next();
  while (!step.done) {
    step = steps.next(await Promise.all(step.value.map((call) => gitAsync(repoPath, call))));
  }
  return step.value;
}
