import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import Graph from 'graphology';
import { ExtractionCache } from '../cache/extraction-cache.js';
import { extractorFingerprint } from '../cache/extractor-fingerprint.js';
import { LANGUAGE_EXTENSIONS } from '../parsers/language-parsers.js';
import { isSupportedExtension, parseFile } from '../parsers/loader.js';
import type { ModuleRecord } from '../parsers/module-record.js';
import { monomindDir } from '../setup-dir.js';
import { closeDb, type MonographDb, openDb } from '../storage/db.js';
import { deleteEdgesForFile, insertEdges } from '../storage/edge-store.js';
import { deleteNodesForFile, insertNodes } from '../storage/node-store.js';
import { fileId, type MonographEdge, type MonographNode, symbolId, toNormLabel } from '../types.js';
import {
  GLOBAL_PHASES_PENDING_KEY,
  hasPendingGlobalPhases,
  restoreTestEdgesOnOpenDb,
  runGlobalPhasesOnOpenDb,
} from './global-phases.js';
import { stripUntracedImporters } from './incremental-affected.js';
import { findAffectedFiles, relinkFilesInTx } from './incremental-relink.js';
import {
  DOC_EXTENSIONS,
  deleteSummariesForNodeIds,
  refreshAgentRegistryIfNeeded,
  refreshDocsIncremental,
  updateSummariesForFiles,
} from './incremental-summaries.js';
import {
  readCompilerResolution,
  readIndexScope,
  readToolAssets,
  scopeForOptions,
} from './index-scope.js';
import { readManifest, writeManifest } from './manifest.js';
import {
  applyMerkleDiff,
  diffMerkleTree,
  merkleHasTree,
  readAllMerkleParseErrors,
  setMerkleParseErrors,
} from './merkle.js';
import type { BuildOptions, BuildResult } from './orchestrator.js';
import { BUILTIN_BRIDGE_ADAPTERS } from './phases/bridge-adapters/registry.js';
import { bridgeResolverPhase } from './phases/bridge-resolver.js';
import { coverageEdgesPhase } from './phases/coverage-edges.js';
import { ALLOWED_RELATIONS } from './phases/llm-extract.js';
import { ormPhase } from './phases/orm.js';
import { extractCsharpNamespaces } from './phases/parse.js';
import { processesPhase } from './phases/processes.js';
import { testsEdgesPhase } from './phases/tests-edges.js';
import { optimizeAfterBuild } from './post-build-optimize.js';
import { BUILD_MARKER_KEY, type BuildInputs } from './skip-fresh.js';
import type { PipelineContext, PipelineOptions } from './types.js';

export {
  GLOBAL_PHASES_PENDING_KEY,
  hasPendingGlobalPhases,
  runGlobalPhasesOnOpenDb,
} from './global-phases.js';

/** When this many files change at once, fall back to a full clean build. */
export const FULL_REBUILD_THRESHOLD = 25;

/**
 * The sources a sync is shown to leave as a full build does. A change to any
 * other language's takes a full build.
 */
const SYNCS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);

const CONFIG_BASENAMES = new Set([
  'go.mod',
  'go.work',
  'Cargo.toml',
  'jsconfig.json',
  'pnpm-workspace.yaml',
  'package.json',
  'tsconfig.json',
  '.gitignore',
  '.monographignore',
]);

const ENRICHMENT_KEYS = [
  'summary',
  'ua_type',
  'complexity',
  'layer',
  'codeowners',
  'reachabilityRole',
  'cyclomaticComplexity',
  'cognitiveComplexity',
  'crapScore',
  'maintainabilityIndex',
];

function isConfigFile(relPath: string): boolean {
  const name = basename(relPath);
  return CONFIG_BASENAMES.has(name) || /^tsconfig\..+\.json$/.test(name);
}

function readMeta(db: MonographDb, key: string): string | undefined {
  try {
    const row = db.prepare('SELECT value FROM index_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  } catch {
    return undefined;
  }
}

function countGraph(db: MonographDb): { nodes: number; edges: number } {
  const count = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { nodes: count('nodes'), edges: count('edges') };
}

function readEnrichmentForFiles(
  db: MonographDb,
  files: string[],
): Array<{ id: string; patch: string }> {
  if (files.length === 0) return [];
  const stmt = db.prepare(
    `SELECT id, properties FROM nodes
     WHERE file_path = ? AND properties IS NOT NULL AND label != 'Section' AND json_valid(properties)`,
  );
  const out: Array<{ id: string; patch: string }> = [];
  for (const rel of files) {
    const rows = stmt.all(rel) as Array<{ id: string; properties: string }>;
    for (const { id, properties } of rows) {
      const props = (JSON.parse(properties) ?? {}) as Record<string, unknown>;
      const kept = ENRICHMENT_KEYS.filter((k) => props[k] !== undefined).map((k) => [k, props[k]]);
      if (kept.length > 0) out.push({ id, patch: JSON.stringify(Object.fromEntries(kept)) });
    }
  }
  return out;
}

function checkPreconditions(
  db: MonographDb,
  fullOptions: PipelineOptions,
  options: BuildOptions,
): boolean {
  if (fullOptions.force || fullOptions.llmMaxSections > 0) {
    return false;
  }
  if (readMeta(db, BUILD_MARKER_KEY) !== undefined) return false;
  if (!merkleHasTree(db)) return false;
  // No body index, or one from before postings could be deleted: a full build remakes it.
  const bodies = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'node_bodies_fts'").get() as
    | { sql: string }
    | undefined;
  if (!bodies?.sql.includes('contentless_delete')) return false;

  const manifest = readManifest(db);
  if (!manifest || manifest.extractor !== extractorFingerprint()) return false;

  const storedScope = readIndexScope(db);
  if (options.codeOnly !== undefined && scopeForOptions(options.codeOnly) !== storedScope) {
    return false;
  }
  if (options.codeOnly === undefined && storedScope !== null) {
    fullOptions.codeOnly = storedScope === 'code';
  }

  const storedToolAssets = readToolAssets(db) ?? false;
  if (options.includeToolAssets !== undefined && options.includeToolAssets !== storedToolAssets) {
    return false;
  }
  fullOptions.includeToolAssets = storedToolAssets;

  const rawInputs = readMeta(db, 'build_inputs');
  if (!rawInputs) return false;
  try {
    const built = JSON.parse(rawInputs) as BuildInputs;
    const storedCompiler = readCompilerResolution(db) ?? Boolean(built.compilerResolution);
    if (options.compilerResolution !== undefined && options.compilerResolution !== storedCompiler) {
      return false;
    }
    fullOptions.compilerResolution = options.compilerResolution ?? storedCompiler;
    if (fullOptions.compilerResolution) return false;
    if (
      fullOptions.maxFileSizeBytes !== built.maxFileSizeBytes ||
      JSON.stringify(fullOptions.ignore) !== JSON.stringify(built.ignore)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

/** LLM-inferred relations survive a full build; the doc refresh here would drop them. */
function hasInferredConceptEdges(db: MonographDb): boolean {
  const relations = [...ALLOWED_RELATIONS];
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM edges e
         JOIN nodes s ON s.id = e.source_id AND s.label = 'Concept'
         JOIN nodes t ON t.id = e.target_id AND t.label = 'Concept'
         WHERE e.relation IN (${relations.map(() => '?').join(',')})`,
      )
      .get(...relations),
  );
}

/**
 * Attempt a fast Merkle-driven incremental sync inside a single SQLite transaction.
 * Returns `null` when preconditions are not met (caller should fall back to full build).
 */
export async function syncIncrementalLocked(
  repoPath: string,
  dbPath: string,
  changedAbsPaths: string[],
  fullOptions: PipelineOptions,
  options: BuildOptions,
  internal?: { skipTestEdges?: boolean },
): Promise<BuildResult | null> {
  if (!existsSync(dbPath)) return null;
  const root = resolve(repoPath);
  const db = openDb(dbPath);
  const startedAt = Date.now();

  try {
    if (!checkPreconditions(db, fullOptions, options)) return null;

    const forceHashPaths = new Set<string>();
    for (const abs of changedAbsPaths) {
      const rel = relative(root, resolve(abs)).split(sep).join('/');
      if (rel && !rel.startsWith('..')) forceHashPaths.add(rel);
    }

    const diff = diffMerkleTree(db, root, {
      codeOnly: fullOptions.codeOnly,
      ignore: fullOptions.ignore,
      includeToolAssets: fullOptions.includeToolAssets,
      forceHashPaths,
    });

    if (diff.unchanged) {
      if (options.deferGlobalPhases === false && hasPendingGlobalPhases(db)) {
        return await runGlobalPhasesOnOpenDb(db, root, dbPath, fullOptions, options);
      }
      const message = 'Index is fresh (Merkle root unchanged) — skipping rebuild';
      options.onProgress?.({ phase: 'skip', message });
      return { status: 'skipped', reason: 'fresh', message };
    }

    const allChanged = [...diff.added, ...diff.modified, ...diff.deleted];
    const unsynced = allChanged.some((rel) => {
      const ext = extname(rel).toLowerCase();
      return isSupportedExtension(ext) && !SYNCS.has(ext);
    });
    if (unsynced || allChanged.some(isConfigFile) || allChanged.length >= FULL_REBUILD_THRESHOLD) {
      return null;
    }

    const docsChanged = allChanged.some((rel) => DOC_EXTENSIONS.has(extname(rel).toLowerCase()));
    if (docsChanged && !fullOptions.codeOnly && hasInferredConceptEdges(db)) return null;

    const before = countGraph(db);
    const currentFiles = new Set<string>(diff.tree.files.keys());
    const cache = new ExtractionCache(resolve(join(monomindDir(root), 'parse-cache')));
    const ctx: PipelineContext = {
      repoPath: root,
      db,
      graph: new Graph({ multi: true, type: 'directed' }),
      onProgress: options.onProgress ?? (() => {}),
      options: fullOptions,
    };

    db.exec('BEGIN IMMEDIATE');
    try {
      const { changedFiles, reverseDependents, relinkFiles } = findAffectedFiles(
        db,
        root,
        diff.added,
        diff.modified,
        diff.deleted,
        currentFiles,
      );

      const enrichment = readEnrichmentForFiles(db, diff.modified);

      // Clear derived Process rows before re-linking/docs so markdown symbol lookup
      // matches a clean full build (where markdownPhase runs before processesPhase).
      db.exec(
        `DELETE FROM edges WHERE source_id IN (SELECT id FROM nodes WHERE label = 'Process')
            OR target_id IN (SELECT id FROM nodes WHERE label = 'Process')`,
      );
      db.exec("DELETE FROM nodes WHERE label = 'Process'");

      const selectNodeIds = db.prepare('SELECT id FROM nodes WHERE file_path = ?');
      for (const rel of changedFiles) {
        const ids = (selectNodeIds.all(rel) as Array<{ id: string }>).map((r) => r.id);
        deleteSummariesForNodeIds(db, ids);
        deleteEdgesForFile(db, rel);
        deleteNodesForFile(db, rel);
      }

      const parsedRecords = new Map<string, ModuleRecord>();
      const parsedEdgesByFile = new Map<string, MonographEdge[]>();
      const fileContents = new Map<string, string>();
      const parseErrorsByFile = new Map<string, string[]>();
      const changedCodeFileNodes: MonographNode[] = [];
      const newNodes: MonographNode[] = [];
      const newEdges: MonographEdge[] = [];

      const upsertFiles = [...diff.added, ...diff.modified];
      for (const rel of upsertFiles) {
        const ext = extname(rel).toLowerCase();
        if (ext === '.md' || ext === '.markdown') continue;

        const absPath = join(root, rel);
        const parsed = isSupportedExtension(ext) || Boolean(LANGUAGE_EXTENSIONS[ext]);
        const fileErrors: string[] = [];
        let stamp: { mtimeMs: number; size: number };
        try {
          stamp = statSync(absPath);
        } catch (err) {
          if (parsed) {
            const code = (err as NodeJS.ErrnoException)?.code;
            fileErrors.push(`${rel}: unreadable (${code || String(err)})`);
            parseErrorsByFile.set(rel, fileErrors);
          }
          continue;
        }
        if (stamp.size > fullOptions.maxFileSizeBytes) {
          if (parsed) {
            fileErrors.push(`${rel}: skipped (too large)`);
            parseErrorsByFile.set(rel, fileErrors);
          }
          continue;
        }

        let source: string;
        try {
          source = readFileSync(absPath, 'utf-8');
        } catch (err) {
          if (parsed) {
            const code = (err as NodeJS.ErrnoException)?.code;
            fileErrors.push(`${rel}: unreadable (${code || String(err)})`);
            parseErrorsByFile.set(rel, fileErrors);
          }
          continue;
        }

        fileContents.set(rel, source);
        const result = await parseFile(absPath, source, rel);
        const fileSymbols: MonographNode[] = [...result.nodes];
        const fileEdges: MonographEdge[] = [...result.edges];
        if (result.parseErrors.length > 0) fileErrors.push(...result.parseErrors);
        if (result.module) parsedRecords.set(rel, result.module);

        if (ext === '.cs') {
          for (const ns of extractCsharpNamespaces(source, rel)) {
            fileSymbols.push({
              id: symbolId({ filePath: ns.filePath, scope: [], name: ns.name, kind: 'Namespace' }),
              name: ns.name,
              label: 'Namespace',
              normLabel: 'namespace',
              filePath: ns.filePath,
              startLine: ns.line,
              isExported: true,
            });
          }
        }

        if (!result.parseErrors.some((e) => e.includes('grammar load failed'))) {
          try {
            const fileHash = cache.hashContent(source);
            cache.setDeferred(absPath, fileHash, fileSymbols, fileEdges, {
              stamp,
              parseErrors: result.parseErrors,
              module: result.module,
            });
          } catch {
            /* non-fatal */
          }
        }

        if (fileErrors.length > 0) parseErrorsByFile.set(rel, fileErrors);
        parsedEdgesByFile.set(rel, fileEdges);
        newNodes.push(...fileSymbols);
        newEdges.push(...fileEdges);
        changedCodeFileNodes.push({
          id: fileId(rel),
          label: 'File',
          name: basename(rel),
          normLabel: toNormLabel(basename(rel)),
          filePath: rel,
          isExported: false,
        });
      }
      cache.flush();

      if (newNodes.length > 0) insertNodes(db, newNodes);
      const knownNewIds = new Set(newNodes.map((n) => n.id));
      const intraEdges = newEdges.filter((e) => knownNewIds.has(e.targetId));
      if (intraEdges.length > 0) insertEdges(db, intraEdges);

      if (enrichment.length > 0) {
        const restore = db.prepare(
          `UPDATE nodes SET properties = json_patch(COALESCE(properties, '{}'), ?) WHERE id = ?`,
        );
        for (const { id, patch } of enrichment) restore.run(patch, id);
      }

      if (changedCodeFileNodes.length > 0) {
        const ormDeps = new Map<string, unknown>([
          ['structure', { fileNodes: changedCodeFileNodes, folderNodes: [], containsEdges: [] }],
        ]);
        await ormPhase.execute(ctx, ormDeps);
      }

      // A deleted file is not re-linked, so nothing else would drop its entries.
      stripUntracedImporters(db, new Set(diff.deleted));

      const codeRelinkFiles = new Set<string>(
        [...relinkFiles].filter((rel) => !DOC_EXTENSIONS.has(extname(rel).toLowerCase())),
      );
      const codeReverseDeps = new Set<string>(
        [...reverseDependents].filter((rel) => !DOC_EXTENSIONS.has(extname(rel).toLowerCase())),
      );
      await relinkFilesInTx(ctx, {
        relinkFiles: codeRelinkFiles,
        reverseDependents: codeReverseDeps,
        parsedRecords,
        parsedEdgesByFile,
        fileContents,
        cache,
      });

      const codeFilesChanged = allChanged.some(
        (rel) => !DOC_EXTENSIONS.has(extname(rel).toLowerCase()),
      );
      const refreshedDocFiles = await refreshDocsIncremental(
        ctx,
        currentFiles,
        docsChanged,
        codeFilesChanged,
      );

      const refreshedAgents = await refreshAgentRegistryIfNeeded(ctx);
      const allAbsPaths = [...currentFiles].map((rel) => join(root, rel));
      if (BUILTIN_BRIDGE_ADAPTERS.some((a) => a.detect(ctx, allAbsPaths))) {
        db.exec("DELETE FROM edges WHERE relation = 'CALLS' AND reason LIKE '% bridge (%'");
        await bridgeResolverPhase.execute(
          ctx,
          new Map([['scan', { filePaths: allAbsPaths, totalBytes: 0, sensitiveSkipped: 0 }]]),
        );
      }

      if (!internal?.skipTestEdges && options.deferGlobalPhases !== false) {
        await testsEdgesPhase.execute(ctx, new Map());
        await coverageEdgesPhase.execute(ctx, new Map());
      }
      await processesPhase.execute(ctx, new Map());

      const filesToSummarize = new Set<string>([
        ...upsertFiles,
        ...codeReverseDeps,
        ...refreshedDocFiles,
      ]);
      updateSummariesForFiles(ctx, filesToSummarize, { refreshAgents: refreshedAgents });

      applyMerkleDiff(db, diff);
      setMerkleParseErrors(db, parseErrorsByFile);
      const allParseErrors = readAllMerkleParseErrors(db);
      const summarized = (
        db.prepare('SELECT COUNT(*) AS n FROM node_summaries_fts').get() as { n: number }
      ).n;
      const activeScope = scopeForOptions(fullOptions.codeOnly);
      db.prepare("INSERT OR REPLACE INTO index_meta VALUES ('indexed_at', ?)").run(
        new Date().toISOString(),
      );
      writeManifest(db, {
        startedAt,
        scope: activeScope,
        toolAssets: fullOptions.includeToolAssets ?? false,
        commit: readMeta(db, 'last_commit_hash') ?? null,
        summarized,
        parseErrors: allParseErrors,
      });
      if (options.deferGlobalPhases !== false) {
        db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)').run(
          GLOBAL_PHASES_PENDING_KEY,
          '1',
        );
      }

      const after = countGraph(db);
      db.exec('COMMIT');
      optimizeAfterBuild(db, newNodes.length);

      const elapsed = Date.now() - startedAt;
      options.onProgress?.({
        phase: 'incremental',
        message: `Incremental sync: ${allChanged.length} changed, ${reverseDependents.size} reverse-linked (${elapsed}ms)`,
      });

      let finalAfter = after;
      if (options.deferGlobalPhases === false) {
        try {
          const globalResult = await runGlobalPhasesOnOpenDb(
            db,
            root,
            dbPath,
            fullOptions,
            options,
          );
          if (globalResult.status === 'built') {
            finalAfter = { nodes: globalResult.nodes.after, edges: globalResult.edges.after };
          }
        } catch (err) {
          await restoreTestEdgesOnOpenDb(db, root, fullOptions, options);
          throw err;
        }
      }

      return {
        status: 'built',
        nodes: { before: before.nodes, after: finalAfter.nodes },
        edges: { before: before.edges, after: finalAfter.edges },
      };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    }
  } finally {
    closeDb(db);
  }
}
