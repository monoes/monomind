import { execSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import Graph from 'graphology';
import { analyzeChurn } from '../analysis/churn.js';
import { ExtractionCache } from '../cache/extraction-cache.js';
import { resolveWithTypeScript } from '../compiler/resolve.js';
import { generateGraphReport } from '../reporting/graph-report.js';
import { monomindDir } from '../setup-dir.js';
import { recordRefreshFailure } from '../staleness/refresh-status.js';
import {
  BUILD_WORKTREE_KEY,
  captureBuildWorktree,
  settleBuildWorktree,
} from '../staleness/worktree-state.js';
import { closeDb, openDb } from '../storage/db.js';
import { MonographError, type PipelineProgress, type SuggestedQuestion } from '../types.js';
import { acquireBuildLock, type BuildLockHolder, describeBuildLockHolder } from './build-lock.js';
import {
  persistBuildMerkle,
  runGlobalPhasesLocked,
  tryRunPendingGlobalPhases,
} from './global-phases.js';
import { resetGraph } from './graph-reset.js';
import { syncIncrementalLocked } from './incremental-sync.js';
import {
  readIndexScope,
  readToolAssets,
  scopeForOptions,
  writeIndexScope,
  writeToolAssets,
} from './index-scope.js';
import { writeManifest } from './manifest.js';
import { diffMerkleTree, type MerkleDiff, type MerkleWalkOptions } from './merkle.js';
import { agentRegistryPhase } from './phases/agent-registry.js';
import { bridgeResolverPhase } from './phases/bridge-resolver.js';
import { communitiesPhase } from './phases/communities.js';
import { contextualProximityPhase } from './phases/contextual-proximity.js';
import { coverageEdgesPhase } from './phases/coverage-edges.js';
import { crossFilePhase } from './phases/cross-file.js';
import { docsParsePhase } from './phases/docs-parse.js';
import { frameworkDetectPhase } from './phases/framework-detect.js';
import { godNodesPhase } from './phases/god-nodes.js';
import { importResolverPhase } from './phases/import-resolver.js';
import { llmExtractPhase } from './phases/llm-extract.js';
import { markdownPhase } from './phases/markdown.js';
import { mroPhase } from './phases/mro.js';
import { ormPhase } from './phases/orm.js';
import { type ParseOutput, parsePhase } from './phases/parse.js';
import { pdfParsePhase } from './phases/pdf-parse.js';
import { processesPhase } from './phases/processes.js';
import { routesPhase } from './phases/routes.js';
import { type ScanOutput, scanPhase } from './phases/scan.js';
import { clearWorkspacePackageMapCache, scopeResolutionPhase } from './phases/scope-resolution.js';
import { structurePhase } from './phases/structure.js';
import { suggestPhase } from './phases/suggest.js';
import { summariesPhase } from './phases/summaries.js';
import { surprisesPhase } from './phases/surprises.js';
import { testsEdgesPhase } from './phases/tests-edges.js';
import { toolsPhase } from './phases/tools.js';
import { wildcardSynthesisPhase } from './phases/wildcard-phase.js';
import { optimizeAfterBuild, trackNodeChanges } from './post-build-optimize.js';
import { PipelineRunner } from './runner.js';
import {
  BUILD_MARKER_KEY,
  captureBuildInputs,
  freshIndexMessage,
  writeBuildInputs,
} from './skip-fresh.js';
import { syncBuildLocked } from './sync-build.js';
import type { PipelineContext, PipelineOptions } from './types.js';
import { DEFAULT_OPTIONS } from './types.js';

/** Page cache of the build connection: an upper bound, allocated as needed. */
const BUILD_CACHE_KIB = 256 * 1024;

function getCurrentCommitHash(repoPath: string): string | null {
  try {
    // #371: an unborn HEAD (no commits yet) is expected — keep git's error off the console.
    return execSync('git rev-parse HEAD', {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

export interface BuildOptions extends Partial<PipelineOptions> {
  onProgress?: (p: PipelineProgress) => void;
  force?: boolean;
  /**
   * Skip the rebuild when the index is already current (default true): it matches
   * HEAD and the files it was built from, the last build finished and no refresh
   * has failed since, and it was built by this extractor with the settings asked
   * for. Parser warnings, missing source included, do not force a rebuild.
   * `force` rebuilds regardless.
   */
  incremental?: boolean;
  /**
   * Bring a changed project up to date by re-reading only what changed, where
   * that leaves what a full build would (default false). Unlike a full build it
   * does not repair rows that no changed file accounts for.
   */
  sync?: boolean;
  /**
   * Where to write GRAPH_REPORT.md; a relative path resolves against the repo.
   * Defaults to $MONOGRAPH_REPORT_PATH, else `.monomind/GRAPH_REPORT.md` (#414 —
   * pass `'GRAPH_REPORT.md'` for the pre-#414 repo-root location).
   */
  reportPath?: string;
  /**
   * When true (default on `buildIncrementalAsync`), defer global phases
   * (community clustering, centrality, GRAPH_REPORT.md) to an idle step.
   */
  deferGlobalPhases?: boolean;
}

/**
 * What a build call actually did. A resolved promise alone does not mean the
 * graph changed: a build that found the lock held or the index fresh returns
 * without writing, and callers that report outcomes (the watcher) need to tell
 * those apart (#338).
 */
export type BuildResult =
  | {
      status: 'built';
      nodes: { before: number; after: number };
      edges: { before: number; after: number };
    }
  | {
      status: 'skipped';
      reason: 'locked' | 'fresh';
      message: string;
      /** Who holds the build lock, when a build was skipped for it (#340). */
      holder?: BuildLockHolder;
    };

/** Throws unless `repoPath` is a directory: a build must not create the root it was asked to index. */
function requireDirectory(repoPath: string): void {
  const root = resolve(repoPath);
  let found = false;
  try {
    found = statSync(root).isDirectory();
  } catch {
    /* missing, or its parent cannot be read */
  }
  if (!found) {
    throw new MonographError(
      `Not an existing directory: ${root}. Nothing was created; pass the root of the repository to index.`,
    );
  }
}

function countGraph(db: ReturnType<typeof openDb>): { nodes: number; edges: number } {
  const count = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { nodes: count('nodes'), edges: count('edges') };
}

function withBuildLock<T>(
  repoPath: string,
  options: BuildOptions,
  fn: (dbPath: string, fullOptions: PipelineOptions) => Promise<T>,
): Promise<T | BuildResult> {
  requireDirectory(repoPath);
  const dbPath = resolve(join(monomindDir(repoPath), 'monograph.db'));
  const fullOptions: PipelineOptions = { ...DEFAULT_OPTIONS, ...options };
  clearWorkspacePackageMapCache(repoPath);

  const lock = acquireBuildLock(dbPath);
  if (!lock.acquired) {
    const who = lock.holder ? ` ${describeBuildLockHolder(lock.holder)}` : '';
    const message = `Another build${who} is in progress — skipping`;
    options.onProgress?.({ phase: 'skip', message });
    return Promise.resolve({
      status: 'skipped',
      reason: 'locked',
      message,
      holder: lock.holder ?? undefined,
    });
  }
  return fn(dbPath, fullOptions)
    .catch((err) => {
      recordRefreshFailure(dbPath, err);
      throw err;
    })
    .finally(() => lock.release());
}

export async function buildAsync(
  repoPath: string,
  options: BuildOptions = {},
): Promise<BuildResult> {
  return withBuildLock(repoPath, options, (dbPath, fullOptions) =>
    buildAsyncLocked(repoPath, dbPath, fullOptions, options),
  );
}

async function buildAsyncLocked(
  repoPath: string,
  dbPath: string,
  fullOptions: PipelineOptions,
  options: BuildOptions,
): Promise<BuildResult> {
  const root = resolve(repoPath);
  const reportOpt = options.reportPath ?? (process.env.MONOGRAPH_REPORT_PATH || undefined);
  const reportPath = reportOpt ? resolve(repoPath, reportOpt) : undefined;

  if ((options.incremental ?? true) && !options.force) {
    const message = freshIndexMessage(dbPath, root, fullOptions, {
      codeOnly: options.codeOnly,
      includeToolAssets: options.includeToolAssets,
      reportPath,
    });
    if (message) {
      options.onProgress?.({ phase: 'skip', message });
      return { status: 'skipped', reason: 'fresh', message };
    }
    const idleResult = await tryRunPendingGlobalPhases(repoPath, dbPath, fullOptions, options);
    if (idleResult) return idleResult;
  }

  // Parse-cache eviction. The cache only ever grows via writes (parse.ts's
  // ExtractionCache); nothing else prunes entries for files that were
  // deleted/renamed or haven't been touched in a long time.
  try {
    const parseCache = new ExtractionCache(resolve(join(monomindDir(repoPath), 'parse-cache')));
    const removed = parseCache.prune();
    if (removed > 0) {
      options.onProgress?.({
        phase: 'prune',
        message: `Parse cache: pruned ${removed} stale entries`,
      });
    }
  } catch {
    /* non-fatal — cache pruning must never block a build */
  }

  if (options.sync && (options.incremental ?? true) && !options.force) {
    const synced = await syncBuildLocked(repoPath, dbPath, fullOptions, options);
    if (synced) return synced;
  }

  const db = openDb(dbPath);
  // The build rewrites the whole graph in one transaction. With SQLite's 2 MB
  // default cache the same index pages spill to the WAL over and over.
  db.pragma(`cache_size = -${BUILD_CACHE_KIB}`);
  const before = countGraph(db);
  const nodeChanges = trackNodeChanges(db);

  // Source-scope continuity (issue: a code-only auto-refresh wiped every
  // previously-indexed Document node). A caller that doesn't state a scope
  // inherits whatever the index was last built with, so a refresh can never
  // silently narrow coverage; an explicit `codeOnly` from the caller still wins.
  const storedScope = readIndexScope(db);
  if (options.codeOnly === undefined && storedScope !== null) {
    fullOptions.codeOnly = storedScope === 'code';
  }
  const activeScope = scopeForOptions(fullOptions.codeOnly);
  // Tool-asset indexing is a per-project opt-in kept the same way: an explicit
  // value wins and is stored, an unstated one inherits the stored setting.
  fullOptions.includeToolAssets = options.includeToolAssets ?? readToolAssets(db) ?? false;
  options.onProgress?.({ phase: 'scope', message: `Index scope: ${activeScope}` });

  // The whole build is one SQL transaction: it starts by emptying the graph, and
  // a phase throwing (e.g. issue #40's FK violation) must leave the previous
  // graph in place rather than a partial one. BEGIN/COMMIT/
  // ROLLBACK are issued directly via db.exec() rather than better-sqlite3's
  // `.transaction()` helper, which requires a synchronous callback — the
  // phases below are async. This is still safe: every phase writes through
  // this same single connection, so SQLite serializes them regardless of how
  // the JS event loop interleaves the awaits between phases.
  const buildStartedAt = Date.now();
  // Read before any file is: a commit or an edit made during the build must
  // leave the index stale, not recorded as indexed.
  const hash = getCurrentCommitHash(root);
  const report = reportPath && relative(root, reportPath).split(sep).join('/');
  const startedFrom = captureBuildWorktree(root, report);
  const inputs = captureBuildInputs(
    root,
    fullOptions,
    reportPath ?? join(monomindDir(root), 'GRAPH_REPORT.md'),
  );
  try {
    // Committed on its own, so that it outlives a build that never finishes.
    db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)').run(BUILD_MARKER_KEY, '1');
    // IMMEDIATE: other processes read and write this file during a build (#880), and
    // a deferred transaction that read before their commit fails on its first write.
    db.exec('BEGIN IMMEDIATE');
    const finishGraph = resetGraph(db, fullOptions);
    const graph = new Graph({ multi: true, type: 'directed' });
    const ctx: PipelineContext = {
      repoPath: resolve(repoPath),
      db,
      graph,
      onProgress: options.onProgress ?? (() => {}),
      options: fullOptions,
    };

    const runner = new PipelineRunner([
      scanPhase,
      frameworkDetectPhase,
      structurePhase,
      parsePhase,
      markdownPhase,
      docsParsePhase,
      pdfParsePhase,
      contextualProximityPhase,
      llmExtractPhase,
      routesPhase,
      toolsPhase,
      ormPhase,
      crossFilePhase,
      wildcardSynthesisPhase,
      importResolverPhase,
      scopeResolutionPhase,
      bridgeResolverPhase,
      mroPhase,
      communitiesPhase,
      processesPhase,
      godNodesPhase,
      surprisesPhase,
      suggestPhase,
      agentRegistryPhase,
      summariesPhase,
      testsEdgesPhase,
      coverageEdgesPhase,
    ]);

    const outputs = await runner.run(ctx);
    if (fullOptions.compilerResolution) {
      ctx.onProgress({ phase: 'ts-compiler', message: 'running TypeScript compiler pass' });
      const tsReport = await resolveWithTypeScript(db, ctx.repoPath, {
        onWarning: (msg) => ctx.onProgress({ phase: 'warning', message: msg }),
      });
      if (tsReport.addedCalls > 0 || tsReport.upgraded > 0 || tsReport.replacedHeuristic > 0) {
        await testsEdgesPhase.execute(ctx, outputs);
      }
      ctx.onProgress({
        phase: 'ts-compiler',
        message: tsReport.available
          ? `confirmed ${tsReport.confirmed}, added ${tsReport.addedCalls} calls / ${tsReport.addedReferences} refs, replaced ${tsReport.replacedHeuristic} heuristic in ${(tsReport.durationMs / 1000).toFixed(1)}s`
          : `skipped (${tsReport.unavailableReason ?? 'typescript unavailable'})`,
      });
    }
    finishGraph();

    // MONO-2: surface parse-time errors (malformed files, failed grammar loads,
    // unreadable sources) to the user. parsePhase already collects these into
    // its output's `parseErrors` array, but without this wiring the warnings
    // stay invisible — the build silently produces a partial graph.
    const parseOut = outputs.get('parse') as ParseOutput | undefined;
    const scanOut = outputs.get('scan') as ScanOutput | undefined;
    const parseErrors = parseOut?.parseErrors ?? [];
    if (parseErrors.length > 0) {
      const summary = `${parseErrors.length} parse warning(s): ${parseErrors.slice(0, 3).join('; ')}${parseErrors.length > 3 ? ` (+${parseErrors.length - 3} more)` : ''}`;
      if (options.onProgress) {
        for (const err of parseErrors) {
          options.onProgress({ phase: 'warning', message: err } as PipelineProgress);
        }
      } else {
        process.stderr.write(`[monograph] ${summary}\n`);
      }
    }

    // Populate churnScore on File nodes from git history (6-month window)
    try {
      const churnResult = await analyzeChurn(ctx.repoPath, '6m');
      if (churnResult.files.length > 0) {
        const graphFiles = new Set(
          (
            db
              .prepare("SELECT file_path FROM nodes WHERE label = 'File' AND file_path IS NOT NULL")
              .all() as { file_path: string }[]
          ).map((r) => r.file_path),
        );
        const graphChurn = churnResult.files.filter((f) => graphFiles.has(f.path));
        const maxWeighted = graphChurn.reduce((m, f) => Math.max(m, f.weightedCommits), 0);
        if (maxWeighted > 0) {
          const updateProps = db.prepare(
            "UPDATE nodes SET properties = json_set(COALESCE(properties, '{}'), '$.churnScore', ?) WHERE file_path = ? AND label = 'File'",
          );
          db.transaction(() => {
            for (const f of graphChurn) updateProps.run(f.weightedCommits / maxWeighted, f.path);
          })();
        }
      }
    } catch {
      /* non-fatal */
    }

    const endedAt = startedFrom && captureBuildWorktree(root, report);
    // Empty when git could not say: a check then trusts no uncommitted path.
    const record =
      startedFrom && endedAt ? JSON.stringify(settleBuildWorktree(startedFrom, endedAt)) : '';
    db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)').run(BUILD_WORKTREE_KEY, record);
    if (hash) {
      db.prepare("INSERT OR REPLACE INTO index_meta VALUES ('last_commit_hash', ?)").run(hash);
    } else {
      const msg = 'Could not determine git HEAD — staleness tracking will be unavailable';
      if (options.onProgress) {
        options.onProgress({ phase: 'warning', message: msg } as PipelineProgress);
      } else {
        process.stderr.write(`[monograph] ${msg}\n`);
      }
    }
    db.prepare("INSERT OR REPLACE INTO index_meta VALUES ('indexed_at', ?)").run(
      new Date().toISOString(),
    );
    writeIndexScope(db, activeScope);
    writeToolAssets(db, fullOptions.includeToolAssets);
    writeBuildInputs(db, inputs);
    writeManifest(db, {
      startedAt: buildStartedAt,
      scope: activeScope,
      toolAssets: fullOptions.includeToolAssets,
      commit: hash ?? null,
      summarized:
        (outputs.get('summaries') as { summarized?: number } | undefined)?.summarized ?? 0,
      parseErrors,
    });
    persistBuildMerkle(
      db,
      root,
      scanOut?.filePaths ?? [],
      parseErrors,
      parseOut?.moduleRecords,
      buildStartedAt,
    );
    const after = countGraph(db);
    db.exec('COMMIT');

    // This MUST run after COMMIT (issue #91): the async generateGraphReport
    // overload opens its own DB connection, which in WAL mode only sees the last
    // committed snapshot — run inside the open transaction, it would render the
    // report from the previous build (or an empty DB on the first build).
    try {
      const suggestOut = outputs.get('suggest') as { questions: SuggestedQuestion[] } | undefined;
      const questions = suggestOut?.questions ?? [];
      await generateGraphReport(resolve(repoPath), reportPath, dbPath, questions);
    } catch {
      // Report generation is non-fatal — the build itself already committed.
    }
    db.prepare('DELETE FROM index_meta WHERE key = ?').run(BUILD_MARKER_KEY);
    // After the marker is gone: the graph is complete, and what follows only speeds up reads.
    optimizeAfterBuild(db, nodeChanges.count());
    return {
      status: 'built',
      nodes: { before: before.nodes, after: after.nodes },
      edges: { before: before.edges, after: after.edges },
    };
  } catch (err) {
    // Best-effort: if the connection is already broken (e.g. the failure was
    // itself a corrupt-database error), rolling back can throw too — the
    // original error is what matters and must not be masked by this one.
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    closeDb(db);
  }
}

/**
 * Discover dirty files against the persisted per-directory Merkle hash tree
 * in `.monomind/monograph.db` without spawning `git status`.
 */
export function discoverDirtyFiles(repoPath: string, options: MerkleWalkOptions = {}): MerkleDiff {
  requireDirectory(repoPath);
  const root = resolve(repoPath);
  const dbPath = resolve(join(monomindDir(root), 'monograph.db'));
  const db = openDb(dbPath);
  try {
    return diffMerkleTree(db, root, options);
  } finally {
    closeDb(db);
  }
}

/** Run deferred global phases (communities, centrality, GRAPH_REPORT.md) as an idle step. */
export async function runGlobalPhasesAsync(
  repoPath: string,
  options: BuildOptions = {},
): Promise<BuildResult> {
  return withBuildLock(repoPath, options, (dbPath, fullOptions) =>
    runGlobalPhasesLocked(repoPath, dbPath, fullOptions, options),
  );
}

/**
 * Incrementally sync the graph using the persisted Merkle tree for dirty-file
 * discovery and re-parsing/re-linking only changed files plus their 1-hop
 * reverse importers and callers in a single transaction, deferring global
 * phases (communities, centrality, GRAPH_REPORT.md) to {@link runGlobalPhasesAsync}.
 */
export async function buildIncrementalAsync(
  repoPath: string,
  changedAbsPaths?: string[],
  options: BuildOptions = {},
): Promise<BuildResult | null> {
  if (changedAbsPaths !== undefined && changedAbsPaths.length === 0) return null;
  return withBuildLock(repoPath, options, async (dbPath, fullOptions) => {
    const inc = await syncIncrementalLocked(
      repoPath,
      dbPath,
      changedAbsPaths ?? [],
      fullOptions,
      options,
    );
    if (inc !== null) return inc;
    const full = await buildAsyncLocked(repoPath, dbPath, fullOptions, {
      ...options,
      incremental: false,
    });
    if (full.status === 'built') {
      options.onProgress?.({
        phase: 'incremental',
        message: `Rebuilt after ${(changedAbsPaths ?? []).length} changed file(s)`,
      });
    }
    return full;
  });
}
