import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { ExtractionCache } from '../cache/extraction-cache.js';
import { parseFile } from '../parsers/loader.js';
import type { ModuleRecord } from '../parsers/module-record.js';
import { insertEdges } from '../storage/edge-store.js';
import type { MonographEdge, MonographNode } from '../types.js';
import { CONFIDENCE_SCORE, makeId } from '../types.js';
import { mergeUntracedImporters, stripUntracedImporters } from './incremental-affected.js';
import { setMerkleUnresolvedSpecs } from './merkle.js';
import {
  CJS_MJS_EXTS,
  extractCallSites,
  isSupportedExt,
  TS_JS_EXTS,
} from './phases/call-site-extractors.js';
import {
  type BoundImport,
  buildWorkspacePackageMap,
  type FileImports,
  importsOfRecord,
  linkModules,
  type ModuleLinks,
  resolveModuleSpecifier,
} from './phases/module-resolution.js';
import { packageImports } from './phases/package-imports.js';
import { ReceiverTypes } from './phases/receiver-types.js';
import { routesPhase } from './phases/routes.js';
import { emitEdge, prepareEdgeStmts } from './phases/scope-resolution-edges.js';
import {
  buildClassMembers,
  buildEnclosingIndex,
  buildFunctionIndex,
  buildInterfaceIndex,
  buildLineOffsets,
  findEnclosingSymbolId,
} from './phases/scope-resolution-function-index.js';
import { resolveTarget, type SymbolIndex } from './phases/scope-resolution-target.js';
import { toolsPhase } from './phases/tools.js';
import { writeTypeEdges } from './phases/type-edges.js';
import { UntracedImports } from './phases/untraced-imports.js';
import { valueReferenceWriter } from './phases/value-references.js';
import { indexForWildcards, synthesizeWildcardImports } from './phases/wildcard-synthesis.js';
import type { PipelineContext } from './types.js';

export { findAffectedFiles } from './incremental-affected.js';

const NO_IMPORTS: FileImports = { bindings: new Map(), modules: new Map() };
const PY_EXTS = new Set(['.py']);
const PACKAGE_EXTS = new Set(['.go', '.java', '.rs']);
const RE_EXPORT_RE = /export\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g;
const RELINKABLE_RELATIONS = [
  'CALLS',
  'IMPORTS',
  'RE_EXPORTS',
  'REFERENCES',
  'EXTENDS',
  'IMPLEMENTS',
  'HANDLES_ROUTE',
  'HANDLES_TOOL',
] as const;

const IMPORT_REASON = {
  static: null,
  require: 'require',
  dynamic: 'dynamic import',
  mock: 'vi.mock',
  reexport: null,
} as const;

export interface RelinkInput {
  relinkFiles: Set<string>;
  reverseDependents: Set<string>;
  parsedRecords: Map<string, ModuleRecord>;
  parsedEdgesByFile: Map<string, MonographEdge[]>;
  fileContents: Map<string, string>;
  cache: ExtractionCache;
}

function readSourceSafe(
  repoPath: string,
  rel: string,
  cache: Map<string, string>,
): string | undefined {
  const existing = cache.get(rel);
  if (existing !== undefined) return existing;
  try {
    const content = readFileSync(join(repoPath, rel), 'utf-8');
    cache.set(rel, content);
    return content;
  } catch {
    return undefined;
  }
}

/**
 * Re-link ONLY `relinkFiles` (changed files + 1-hop reverse importers/callers)
 * inside the caller's open SQLite transaction.
 */
export async function relinkFilesInTx(ctx: PipelineContext, input: RelinkInput): Promise<void> {
  const db = ctx.db;
  const { relinkFiles, reverseDependents, parsedRecords, parsedEdgesByFile, fileContents, cache } =
    input;
  if (relinkFiles.size === 0) return;

  // 1. Load all current File nodes from DB (single fast indexed scan).
  const dbFileRows = db
    .prepare("SELECT id, file_path FROM nodes WHERE label = 'File' AND file_path IS NOT NULL")
    .all() as Array<{ id: string; file_path: string }>;
  const fileNodesByPath = new Map<string, MonographNode>();
  const fileIdByPath = new Map<string, string>();
  for (const row of dbFileRows) {
    fileIdByPath.set(row.file_path, row.id);
    fileNodesByPath.set(row.file_path, {
      id: row.id,
      label: 'File',
      name: row.file_path.split('/').pop() ?? row.file_path,
      normLabel: '',
      filePath: row.file_path,
      isExported: false,
    });
  }
  const knownFiles = new Set<string>(fileNodesByPath.keys());
  const workspaceMap = buildWorkspacePackageMap(ctx.repoPath);

  // 2. Delete relinkable outgoing edges & Route/Tool nodes for reverseDependents.
  if (reverseDependents.size > 0) {
    const relPlaceholders = RELINKABLE_RELATIONS.map(() => '?').join(',');
    const delOut = db.prepare(
      `DELETE FROM edges
       WHERE source_id IN (SELECT id FROM nodes WHERE file_path = ?)
         AND relation IN (${relPlaceholders})`,
    );
    const delRouteToolEdges = db.prepare(
      `DELETE FROM edges
       WHERE source_id IN (SELECT id FROM nodes WHERE file_path = ? AND label IN ('Route', 'Tool'))
          OR target_id IN (SELECT id FROM nodes WHERE file_path = ? AND label IN ('Route', 'Tool'))`,
    );
    const delRouteToolNodes = db.prepare(
      `DELETE FROM nodes WHERE file_path = ? AND label IN ('Route', 'Tool')`,
    );
    for (const rel of reverseDependents) {
      delOut.run(rel, ...RELINKABLE_RELATIONS);
      delRouteToolEdges.run(rel, rel);
      delRouteToolNodes.run(rel);
    }
  }

  // 3. Strip stale untracedImporters entries contributed by relinkFiles.
  stripUntracedImporters(db, relinkFiles);

  // 4. Load ModuleRecord closure (relinkFiles + their transitively imported modules).
  const moduleRecords = new Map<string, ModuleRecord>(parsedRecords);
  const loadedRecords = new Set<string>(parsedRecords.keys());
  const recordQueue: string[] = [...relinkFiles];

  const loadRecordFor = async (rel: string): Promise<ModuleRecord | undefined> => {
    if (loadedRecords.has(rel)) return moduleRecords.get(rel);
    loadedRecords.add(rel);
    const ext = extname(rel).toLowerCase();
    if (!TS_JS_EXTS.has(ext) && !CJS_MJS_EXTS.has(ext)) return undefined;
    const absPath = join(ctx.repoPath, rel);
    const cached = cache.getWithStat(absPath);
    if (cached?.module) {
      moduleRecords.set(rel, cached.module);
      if (relinkFiles.has(rel) && !parsedEdgesByFile.has(rel)) {
        parsedEdgesByFile.set(rel, cached.edges);
      }
      return cached.module;
    }
    const source = readSourceSafe(ctx.repoPath, rel, fileContents);
    if (!source) return undefined;
    const parsed = await parseFile(absPath, source, rel);
    if (parsed.module) moduleRecords.set(rel, parsed.module);
    if (relinkFiles.has(rel) && !parsedEdgesByFile.has(rel)) {
      parsedEdgesByFile.set(rel, parsed.edges);
    }
    return parsed.module;
  };

  while (recordQueue.length > 0) {
    const rel = recordQueue.shift()!;
    const rec = await loadRecordFor(rel);
    if (!rec) continue;
    for (const { specifier } of rec.specifiers) {
      const target = resolveModuleSpecifier(rel, specifier, ctx.repoPath, knownFiles, workspaceMap);
      if (target && !loadedRecords.has(target)) recordQueue.push(target);
    }
  }

  // 5. Scoped cross-file RE_EXPORTS resolution for relinkFiles.
  const resolvedReExports: MonographEdge[] = [];
  for (const rel of relinkFiles) {
    const fileNode = fileNodesByPath.get(rel);
    if (!fileNode) continue;
    const rawEdges = parsedEdgesByFile.get(rel) ?? [];
    const reExportEdges = rawEdges.filter((e) => e.relation === 'RE_EXPORTS');
    if (reExportEdges.length === 0) continue;
    const source = readSourceSafe(ctx.repoPath, rel, fileContents);
    if (!source) continue;
    const specByPlaceholder = new Map<string, string>();
    RE_EXPORT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = RE_EXPORT_RE.exec(source)) !== null) {
      specByPlaceholder.set(makeId('import', m[1]!), m[1]!);
    }
    for (const edge of reExportEdges) {
      const specifier = specByPlaceholder.get(edge.targetId);
      if (!specifier) continue;
      const resolvedPath = resolveModuleSpecifier(
        rel,
        specifier,
        ctx.repoPath,
        knownFiles,
        workspaceMap,
      );
      if (!resolvedPath) continue;
      const resolvedId = fileIdByPath.get(resolvedPath);
      if (!resolvedId || resolvedId === edge.targetId) continue;
      resolvedReExports.push({
        ...edge,
        id: makeId(fileNode.id, resolvedId, 'reexports_resolved'),
        sourceId: fileNode.id,
        targetId: resolvedId,
        confidence: 'INFERRED',
        confidenceScore: CONFIDENCE_SCORE.INFERRED,
      });
    }
  }
  if (resolvedReExports.length > 0) insertEdges(db, resolvedReExports);

  // 6. Scoped wildcard-synthesis for relinkFiles (before scope-resolution).
  const wildcardExportRows = db
    .prepare(
      `SELECT id, label, name, norm_label AS normLabel, file_path AS filePath, is_exported AS isExported
       FROM nodes WHERE is_exported = 1 AND label != 'Method'`,
    )
    .all() as Array<Record<string, unknown>>;
  const wildcardNodes: MonographNode[] = [
    ...fileNodesByPath.values(),
    ...wildcardExportRows.map(
      (r) => ({ ...r, isExported: Boolean(r.isExported) }) as unknown as MonographNode,
    ),
  ];
  const wildcardIndex = indexForWildcards(wildcardNodes, resolvedReExports);
  const insertWildcard = db.prepare(`
    INSERT OR IGNORE INTO edges (id, source_id, target_id, relation, confidence, confidence_score)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const rel of relinkFiles) {
    const fileNode = fileNodesByPath.get(rel);
    if (!fileNode) continue;
    const source = readSourceSafe(ctx.repoPath, rel, fileContents);
    if (!source) continue;
    const { synthesizedEdges } = synthesizeWildcardImports(
      fileNode.id,
      source,
      wildcardNodes,
      resolvedReExports,
      wildcardIndex,
    );
    for (const edge of synthesizedEdges) {
      insertWildcard.run(
        edge.id,
        edge.sourceId,
        edge.targetId,
        edge.relation,
        edge.confidence,
        edge.confidenceScore,
      );
    }
  }

  // 7. Scoped scope-resolution for relinkFiles.
  const links: ModuleLinks = linkModules(ctx.repoPath, knownFiles, moduleRecords, fileContents);
  const importCache = new Map<string, FileImports>();
  const computeFileImports = (rel: string): FileImports => {
    const ext = extname(rel).toLowerCase();
    if (TS_JS_EXTS.has(ext) || CJS_MJS_EXTS.has(ext)) return importsOfRecord(rel, links);
    if (PY_EXTS.has(ext)) return links.python.imports(rel);
    if (!PACKAGE_EXTS.has(ext)) return NO_IMPORTS;
    const source = readSourceSafe(ctx.repoPath, rel, fileContents);
    if (!source) return NO_IMPORTS;
    const read = (f: string) => readSourceSafe(ctx.repoPath, f, fileContents);
    const pkgMap = packageImports(ctx.repoPath, rel, source, knownFiles, read);
    if (pkgMap.size === 0) return NO_IMPORTS;
    return {
      bindings: new Map(
        [...pkgMap].map(([local, { file, name }]) => [
          local,
          [{ imported: name, module: file, file, name }],
        ]),
      ),
      modules: new Map(
        [...pkgMap.values()].flatMap(({ file }) => (file ? [[file, 'static' as const]] : [])),
      ),
    };
  };
  const importsByFilePath = (rel: string): FileImports => {
    let cached = importCache.get(rel);
    if (!cached) {
      cached = computeFileImports(rel);
      importCache.set(rel, cached);
    }
    return cached;
  };
  const filePathById = new Map<string, string>();
  for (const [fp, id] of fileIdByPath) filePathById.set(id, fp);
  const importsByFileId = (fid: string): FileImports => {
    const fp = filePathById.get(fid);
    return fp ? importsByFilePath(fp) : NO_IMPORTS;
  };

  const { byFilePath: fnIndex } = buildFunctionIndex(ctx);
  const enclosingIndex = buildEnclosingIndex(ctx);
  const fileOfId = new Map<string, string>();
  for (const [fp, names] of fnIndex) {
    for (const ids of names.values()) for (const id of ids) fileOfId.set(id, fp);
  }
  const untraced = new UntracedImports(fnIndex, fileIdByPath);
  const index: SymbolIndex = {
    fnIndex,
    members: buildClassMembers(ctx),
    interfaces: buildInterfaceIndex(ctx),
    callables: enclosingIndex,
    exportOf: links.exportOf,
    types: new ReceiverTypes(
      (file) => moduleRecords.get(file)?.declarations,
      (file) => importsByFilePath(file),
      links.exportOf,
      links.resolve,
    ),
    records: moduleRecords,
    importsOf: (file) => importsByFilePath(file),
  };

  const edgeStmts = prepareEdgeStmts(db);
  const linkValues = valueReferenceWriter(db, fnIndex);
  const unresolvedByFile = new Map<string, string[]>();

  for (const rel of relinkFiles) {
    const fileNode = fileNodesByPath.get(rel);
    if (!fileNode) continue;
    const ext = extname(rel).toLowerCase();
    if (!isSupportedExt(ext)) continue;

    const source = readSourceSafe(ctx.repoPath, rel, fileContents);
    if (!source) continue;

    const record = moduleRecords.get(rel);
    if (record) {
      const unresolvedSpecs: string[] = [];
      for (const { specifier } of record.specifiers) {
        if (links.resolve(rel, specifier) === null) unresolvedSpecs.push(specifier);
      }
      unresolvedByFile.set(rel, [...new Set(unresolvedSpecs)]);
    }

    const callSites = extractCallSites(rel, fileNode.id, ext, record);
    const lineOffsets = buildLineOffsets(source);
    const enclosing = enclosingIndex.get(rel);
    const imports = importsByFilePath(rel);
    const lexical = TS_JS_EXTS.has(ext) || CJS_MJS_EXTS.has(ext);
    const caller = { filePath: rel, imports, lexical };
    const through = new Set<BoundImport>();
    const reached = new Set<string>();

    for (const site of callSites) {
      if (site.form === 'dynamic') continue;
      const resolved = resolveTarget(site, caller, index);
      if (!resolved) continue;
      const sourceId =
        findEnclosingSymbolId(enclosing, lineOffsets, site.offset, site.within) ??
        site.callerFileNodeId;
      for (const target of [resolved, ...(resolved.also ?? [])]) {
        const { targetId, how } = target;
        if (how !== 'name-only') {
          if (target.through) through.add(target.through);
          const targetFile = fileOfId.get(targetId);
          if (targetFile) reached.add(targetFile);
        }
        emitEdge(edgeStmts, sourceId, targetId, how, target.union);
      }
    }
    if (lexical) untraced.collect(rel, imports, through, reached, record);
    if (record) {
      linkValues(
        { filePath: rel, fileNodeId: fileNode.id, imports, lineOffsets, callables: enclosing },
        record.values,
      );
    }
  }
  mergeUntracedImporters(db, untraced);

  const insertRef = db.prepare(`
    INSERT OR IGNORE INTO edges (id, source_id, target_id, relation, confidence, confidence_score)
    SELECT @id, @source, @target, 'REFERENCES', 'EXTRACTED', 0.85
    WHERE NOT EXISTS (SELECT 1 FROM edges WHERE source_id = @source AND +target_id = @target
      AND +relation = 'REFERENCES')
  `);
  for (const rel of relinkFiles) {
    const record = moduleRecords.get(rel);
    const fileNode = fileNodesByPath.get(rel);
    if (!record || !fileNode) continue;
    for (const entry of record.exports) {
      const passedOn =
        entry.specifier !== undefined
          ? entry.imported !== '*'
          : record.imports.some((i) => !i.range && i.local === entry.local);
      if (!passedOn) continue;
      const definition = links.exportOf(rel, entry.name);
      if (!definition?.name) continue;
      const ids = fnIndex.get(definition.file)?.get(definition.name);
      if (!ids || ids.length === 0) continue;
      const targetId =
        ids.length === 1 ? ids[0] : (ids.find((id) => id.endsWith('_function')) ?? ids[0]);
      insertRef.run({
        id: makeId(fileNode.id, targetId, 'reexport_ref'),
        source: fileNode.id,
        target: targetId,
      });
    }
  }

  writeTypeEdges(db, links, fileIdByPath, importsByFileId, relinkFiles);

  const delOrphanImport = db.prepare(`
    DELETE FROM edges WHERE id IN (
      SELECT e.id FROM edges e
      JOIN nodes s ON e.source_id = s.id
      JOIN nodes t ON e.target_id = t.id
      WHERE s.file_path = ? AND e.relation = 'IMPORTS' AND t.label = 'Variable'
    )
  `);
  for (const rel of relinkFiles) delOrphanImport.run(rel);

  const insertImport = db.prepare(`
    INSERT OR IGNORE INTO edges
      (id, source_id, target_id, relation, confidence, confidence_score, reason)
    VALUES (?, ?, ?, 'IMPORTS', 'EXTRACTED', 0.9, ?)
  `);
  for (const rel of relinkFiles) {
    const fileNode = fileNodesByPath.get(rel);
    if (!fileNode) continue;
    const imports = importsByFilePath(rel);
    for (const [targetPath, kind] of imports.modules) {
      const targetFileId = fileIdByPath.get(targetPath);
      if (!targetFileId || targetFileId === fileNode.id) continue;
      insertImport.run(
        makeId(fileNode.id, targetFileId, 'imports_file'),
        fileNode.id,
        targetFileId,
        IMPORT_REASON[kind],
      );
    }
  }

  const relinkFileNodes = [...relinkFiles]
    .map((rel) => fileNodesByPath.get(rel))
    .filter((n): n is MonographNode => n !== undefined);
  const scopedDeps = new Map<string, unknown>([
    ['structure', { fileNodes: relinkFileNodes, folderNodes: [], containsEdges: [] }],
  ]);
  await routesPhase.execute(ctx, scopedDeps);
  await toolsPhase.execute(ctx, scopedDeps);

  setMerkleUnresolvedSpecs(db, unresolvedByFile);
}
