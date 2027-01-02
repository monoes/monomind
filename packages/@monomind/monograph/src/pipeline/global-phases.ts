import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import Graph from 'graphology';
import { analyzeChurn } from '../analysis/churn.js';
import type { ModuleRecord } from '../parsers/module-record.js';
import { generateGraphReport } from '../reporting/graph-report.js';
import { monomindDir } from '../setup-dir.js';
import {
  BUILD_WORKTREE_KEY,
  captureBuildWorktree,
  settleBuildWorktree,
} from '../staleness/worktree-state.js';
import { closeDb, type MonographDb, openDb } from '../storage/db.js';
import { rowToEdge } from '../storage/edge-store.js';
import { rowToNode } from '../storage/node-store.js';
import type { SuggestedQuestion } from '../types.js';
import {
  readCompilerResolution,
  readIndexScope,
  readToolAssets,
  scopeForOptions,
} from './index-scope.js';
import {
  buildMerkleTreeFromFiles,
  diffMerkleTree,
  saveMerkleTree,
  setMerkleParseErrors,
  setMerkleUnresolvedSpecs,
} from './merkle.js';
import type { BuildOptions, BuildResult } from './orchestrator.js';
import { communitiesPhase } from './phases/communities.js';
import { coverageEdgesPhase } from './phases/coverage-edges.js';
import { godNodesPhase } from './phases/god-nodes.js';
import { buildWorkspacePackageMap, resolveModuleSpecifier } from './phases/module-resolution.js';
import { suggestPhase } from './phases/suggest.js';
import { surprisesPhase } from './phases/surprises.js';
import { testsEdgesPhase } from './phases/tests-edges.js';
import { captureBuildInputs, writeBuildInputs } from './skip-fresh.js';
import type { PipelineContext, PipelineOptions } from './types.js';

export const GLOBAL_PHASES_PENDING_KEY = 'global_phases_pending';

export function hasPendingGlobalPhases(db: MonographDb): boolean {
  try {
    const row = db
      .prepare('SELECT value FROM index_meta WHERE key = ?')
      .get(GLOBAL_PHASES_PENDING_KEY) as { value: string } | undefined;
    return row?.value === '1';
  } catch {
    return false;
  }
}

function countGraph(db: MonographDb): { nodes: number; edges: number } {
  const count = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { nodes: count('nodes'), edges: count('edges') };
}

function getCommitHash(repoPath: string): string | null {
  try {
    return execSync('git rev-parse HEAD', {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Rebuild static and coverage `TESTS` edges on an open DB inside a short
 * transaction — used to recover edges if global phases fail after an
 * incremental sync skipped those phases.
 */
export async function restoreTestEdgesOnOpenDb(
  db: MonographDb,
  root: string,
  fullOptions: PipelineOptions,
  options: BuildOptions,
): Promise<void> {
  const ctx: PipelineContext = {
    repoPath: root,
    db,
    graph: new Graph({ multi: true, type: 'directed' }),
    onProgress: options.onProgress ?? (() => {}),
    options: fullOptions,
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    await testsEdgesPhase.execute(ctx, new Map());
    await coverageEdgesPhase.execute(ctx, new Map());
    db.exec('COMMIT');
  } catch {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
  }
}

/**
 * Run deferred global phases (community clustering, god-node centrality,
 * surprises, suggested questions, churn, and GRAPH_REPORT.md) on an already-open DB.
 */
export async function runGlobalPhasesOnOpenDb(
  db: MonographDb,
  root: string,
  dbPath: string,
  fullOptions: PipelineOptions,
  options: BuildOptions,
): Promise<BuildResult> {
  const before = countGraph(db);
  const reportOpt = options.reportPath ?? (process.env.MONOGRAPH_REPORT_PATH || undefined);
  const reportPath = reportOpt ? resolve(root, reportOpt) : undefined;
  const reportRel = reportPath && relative(root, reportPath).split(sep).join('/');
  const hash = getCommitHash(root);
  const startedFrom = captureBuildWorktree(root, reportRel);
  const inputs = captureBuildInputs(
    root,
    fullOptions,
    reportPath ?? join(monomindDir(root), 'GRAPH_REPORT.md'),
  );

  const ctx: PipelineContext = {
    repoPath: root,
    db,
    graph: new Graph({ multi: true, type: 'directed' }),
    onProgress: options.onProgress ?? (() => {}),
    options: fullOptions,
  };

  let questions: SuggestedQuestion[] = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    // A report written since the sync is read here: this step records its fingerprint.
    await testsEdgesPhase.execute(ctx, new Map());
    await coverageEdgesPhase.execute(ctx, new Map());

    options.onProgress?.({ phase: 'communities' });
    const commOut = await communitiesPhase.execute(ctx, new Map());

    const symbolNodes = (db.prepare('SELECT * FROM nodes').all() as Record<string, unknown>[]).map(
      rowToNode,
    );
    const allEdges = (db.prepare('SELECT * FROM edges').all() as Record<string, unknown>[]).map(
      rowToEdge,
    );

    const deps = new Map<string, unknown>([
      [
        'parse',
        {
          symbolNodes,
          allEdges,
          parseErrors: [],
          fileContents: new Map(),
          moduleRecords: new Map(),
          cacheStats: { hits: 0, misses: 0 },
        },
      ],
      ['cross-file', { resolvedEdges: [] }],
      ['communities', commOut],
      ['mro', { mroEdges: [] }],
    ]);

    options.onProgress?.({ phase: 'god-nodes' });
    const godOut = await godNodesPhase.execute(ctx, deps);
    deps.set('god-nodes', godOut);

    options.onProgress?.({ phase: 'surprises' });
    const surprisesOut = await surprisesPhase.execute(ctx, deps);
    deps.set('surprises', surprisesOut);

    options.onProgress?.({ phase: 'suggest' });
    const suggestOut = await suggestPhase.execute(ctx, deps);
    questions = suggestOut.questions;

    try {
      const churnResult = await analyzeChurn(root, '6m');
      if (churnResult.files.length > 0) {
        const graphFiles = new Set(
          (
            db
              .prepare("SELECT file_path FROM nodes WHERE label = 'File' AND file_path IS NOT NULL")
              .all() as Array<{ file_path: string }>
          ).map((r) => r.file_path),
        );
        const graphChurn = churnResult.files.filter((f) => graphFiles.has(f.path));
        const maxWeighted = graphChurn.reduce((m, f) => Math.max(m, f.weightedCommits), 0);
        if (maxWeighted > 0) {
          const updateProps = db.prepare(`
            UPDATE nodes SET properties = json_set(COALESCE(properties, '{}'), '$.churnScore', ?)
            WHERE file_path = ? AND label = 'File'
          `);
          for (const f of graphChurn) updateProps.run(f.weightedCommits / maxWeighted, f.path);
        }
      }
    } catch {
      /* non-fatal */
    }

    const endedAt = startedFrom && captureBuildWorktree(root, reportRel);
    const record =
      startedFrom && endedAt ? JSON.stringify(settleBuildWorktree(startedFrom, endedAt)) : '';
    db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)').run(BUILD_WORKTREE_KEY, record);
    if (hash) {
      db.prepare("INSERT OR REPLACE INTO index_meta VALUES ('last_commit_hash', ?)").run(hash);
    }
    writeBuildInputs(db, inputs);
    db.prepare('DELETE FROM index_meta WHERE key = ?').run(GLOBAL_PHASES_PENDING_KEY);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }

  try {
    await generateGraphReport(root, reportPath, dbPath, questions);
  } catch {
    /* report generation is non-fatal */
  }
  const after = countGraph(db);
  return {
    status: 'built',
    nodes: { before: before.nodes, after: after.nodes },
    edges: { before: before.edges, after: after.edges },
  };
}

/**
 * Persist the Merkle hash tree and per-file parse-error / unresolved-specifier
 * metadata at the end of a full build (inside its open transaction).
 */
export function persistBuildMerkle(
  db: MonographDb,
  root: string,
  filePaths: string[],
  parseErrors: string[],
  moduleRecords: Map<string, ModuleRecord> | undefined,
  buildStartedAt: number,
): void {
  const tree = buildMerkleTreeFromFiles(root, filePaths, null, { changedSince: buildStartedAt });
  saveMerkleTree(db, tree);

  if (parseErrors.length > 0) {
    const errorsByFile = new Map<string, string[]>();
    for (const msg of parseErrors) {
      const colon = msg.indexOf(':');
      if (colon <= 0) continue;
      const rel = msg.slice(0, colon);
      if (!tree.files.has(rel)) continue;
      const arr = errorsByFile.get(rel);
      if (arr) arr.push(msg);
      else errorsByFile.set(rel, [msg]);
    }
    setMerkleParseErrors(db, errorsByFile);
  }

  if (moduleRecords && moduleRecords.size > 0) {
    const knownFiles = new Set<string>(tree.files.keys());
    const workspaceMap = buildWorkspacePackageMap(root);
    const unresolvedByFile = new Map<string, string[]>();
    for (const [rel, rec] of moduleRecords) {
      if (!knownFiles.has(rel)) continue;
      const unresolved: string[] = [];
      for (const { specifier } of rec.specifiers) {
        if (resolveModuleSpecifier(rel, specifier, root, knownFiles, workspaceMap) === null) {
          unresolved.push(specifier);
        }
      }
      if (unresolved.length > 0) unresolvedByFile.set(rel, [...new Set(unresolved)]);
    }
    setMerkleUnresolvedSpecs(db, unresolvedByFile);
  }

  db.prepare('DELETE FROM index_meta WHERE key = ?').run(GLOBAL_PHASES_PENDING_KEY);
}

/**
 * Run deferred global phases (community clustering, god-node centrality,
 * surprises, suggested questions, churn, and GRAPH_REPORT.md) with a fresh
 * DB connection under an already-held build lock.
 */
export async function runGlobalPhasesLocked(
  repoPath: string,
  dbPath: string,
  fullOptions: PipelineOptions,
  options: BuildOptions,
): Promise<BuildResult> {
  const root = resolve(repoPath);
  const db = openDb(dbPath);
  try {
    const storedScope = readIndexScope(db);
    if (options.codeOnly === undefined && storedScope !== null) {
      fullOptions.codeOnly = storedScope === 'code';
    }
    fullOptions.includeToolAssets = options.includeToolAssets ?? readToolAssets(db) ?? false;
    fullOptions.compilerResolution =
      options.compilerResolution ?? readCompilerResolution(db) ?? false;
    return await runGlobalPhasesOnOpenDb(db, root, dbPath, fullOptions, options);
  } finally {
    closeDb(db);
  }
}

/**
 * If global phases are pending from a previous incremental sync and no files
 * changed on disk since, run only the deferred global phases and return the
 * result; otherwise return `null` so the caller runs a full build.
 */
export async function tryRunPendingGlobalPhases(
  repoPath: string,
  dbPath: string,
  fullOptions: PipelineOptions,
  options: BuildOptions,
): Promise<BuildResult | null> {
  if (!existsSync(dbPath)) return null;
  const root = resolve(repoPath);
  const db = openDb(dbPath);
  try {
    if (!hasPendingGlobalPhases(db) || fullOptions.llmMaxSections > 0) return null;
    const storedScope = readIndexScope(db);
    if (options.codeOnly !== undefined && scopeForOptions(options.codeOnly) !== storedScope) {
      return null;
    }
    const effectiveCodeOnly =
      options.codeOnly ?? (storedScope !== null ? storedScope === 'code' : fullOptions.codeOnly);
    const storedToolAssets = readToolAssets(db) ?? false;
    if (options.includeToolAssets !== undefined && options.includeToolAssets !== storedToolAssets) {
      return null;
    }
    const storedCompiler = readCompilerResolution(db) ?? false;
    if (options.compilerResolution !== undefined && options.compilerResolution !== storedCompiler) {
      return null;
    }
    const diff = diffMerkleTree(db, root, {
      codeOnly: effectiveCodeOnly,
      ignore: fullOptions.ignore,
      includeToolAssets: storedToolAssets,
    });
    if (!diff.unchanged) return null;
    const resolvedOpts: PipelineOptions = {
      ...fullOptions,
      codeOnly: effectiveCodeOnly,
      includeToolAssets: storedToolAssets,
      compilerResolution: options.compilerResolution ?? storedCompiler,
    };
    return await runGlobalPhasesOnOpenDb(db, root, dbPath, resolvedOpts, options);
  } finally {
    closeDb(db);
  }
}
