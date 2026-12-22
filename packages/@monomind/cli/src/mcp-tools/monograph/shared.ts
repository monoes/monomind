import { dirname, join } from 'node:path';
import { monomindDir } from '../../utils/setup-dir.mjs';
import { getProjectCwd } from '../types.js';
import { buildInChild } from './build-process.js';
import {
  _isValidDb,
  gitOutput,
  indexedRevision,
  indexPathOf,
  locateIndex,
} from './index-location.js';
import { triggerBackgroundEmbed } from './semantic.js';

export * from './expansion.js';
export { _isValidDb };

/**
 * Resolve the monograph DB path for a given repo root (defaults to project cwd):
 * its own index, the one at its worktree root (a call from a subdirectory), or
 * from a linked worktree the main checkout's. With none, the path a build of
 * this directory would write; read paths open with `fileMustExist`.
 */
export function getDbPath(repoPathOverride?: string): string {
  const cwd = repoPathOverride ?? getProjectCwd();
  return locateIndex(cwd)?.dbPath ?? indexPathOf(cwd);
}

/** The checkout that owns the index `getDbPath` resolves to. */
export function getIndexRoot(repoPathOverride?: string): string {
  return dirname(dirname(getDbPath(repoPathOverride)));
}

export function text(t: string) {
  return { content: [{ type: 'text' as const, text: t }] };
}

/** A non-data answer of a tool with an outputSchema, which needs structuredContent too. */
export function messageResult(t: string) {
  return { ...text(t), structuredContent: { message: t } };
}

/** The explicit answer when there is no index to read. `note` is appended as is. */
export function noIndexResult(repoPath = getProjectCwd(), note = '') {
  return {
    ...text(
      `Monograph index not built yet. Run monograph_build first. (No monograph index for ${repoPath}, nor in a main checkout of it.)${note}`,
    ),
    isError: true,
  };
}

/** Guard against concurrent background builds of the same DB. */
let _buildInProgress = false;

/** When a rebuild was last started for a root and HEAD: a failing build is not retried at once. */
const _attempts = new Map<string, number>();
const RETRY_AFTER_MS = 60_000;

/**
 * How far the index is from HEAD: `commitsBehind` counts commits HEAD has that
 * the index lacks, which is 0 after checking out an older commit, so freshness
 * is `matchesHead`. Null if the index has never been built or git cannot say.
 */
export async function computeCommitsBehind(
  repoPath: string,
): Promise<{ commitsBehind: number; lastCommit: string; matchesHead: boolean } | null> {
  const dbPath = getDbPath(repoPath);
  if (!_isValidDb(dbPath)) return null;
  const lastCommit = await indexedRevision(dbPath);
  if (!lastCommit) return null;
  const head = gitOutput(repoPath, ['rev-parse', 'HEAD'])?.trim();
  const count = gitOutput(repoPath, ['rev-list', '--count', `${lastCommit}..HEAD`])?.trim();
  if (!head || count === undefined) return null;
  return {
    commitsBehind: parseInt(count, 10),
    lastCommit,
    matchesHead: head.startsWith(lastCommit),
  };
}

/**
 * Fire-and-forget rebuild of an index whose commit is not `head`. Returns
 * whether one was started. A failure is recorded by the build itself, where
 * the freshness report reads it.
 */
export function triggerBackgroundBuild(repoPath: string, head: string): boolean {
  // A shared index belongs to another checkout: refreshing it from here would
  // either index that checkout again and again or create a second index.
  const location = locateIndex(repoPath);
  if (location?.shared) return false;
  const root = location?.root ?? repoPath;
  const attempt = `${root}\0${head.slice(0, 7)}`;
  if (_buildInProgress || Date.now() - (_attempts.get(attempt) ?? 0) < RETRY_AFTER_MS) return false;
  _buildInProgress = true;
  _attempts.set(attempt, Date.now());
  // No `codeOnly` here on purpose: the build reuses the scope the index was
  // last built with. Forcing `codeOnly: true` made this refresh delete every
  // previously-indexed Document node, silently narrowing the graph.
  void buildInChild(root)
    .then((result) => {
      // A build that ran clears the cooldown: the next checkout of this HEAD refreshes again.
      if (result.status !== 'skipped') _attempts.delete(attempt);
      triggerBackgroundEmbed(join(monomindDir(root), 'monograph.db'));
    })
    .catch((e) => {
      if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
        console.error('[triggerBackgroundBuild] staleness-triggered rebuild failed:', e);
    })
    .finally(() => {
      _buildInProgress = false;
    });
  return true;
}

/**
 * BM25 ranks purely on literal keyword overlap, so a doc/concept node whose
 * prose happens to mention task-related words (e.g. a report mentioning
 * "retry" constants) can outrank the actual code symbol the task is really
 * about, which is conceptually related but lexically different (issue #38).
 * Prefer code-symbol hits (Function/Class/Method/...) over doc-type hits
 * (Document/Concept/Section/...) when there are any, falling back to the
 * full hit list so a genuinely doc-only task still gets results.
 */
export function preferSymbolHits<T extends { label: string }>(
  hits: T[],
  symbolLabels: ReadonlySet<string>,
): T[] {
  const symbolHits = hits.filter((h) => symbolLabels.has(h.label));
  return symbolHits.length > 0 ? symbolHits : hits;
}
