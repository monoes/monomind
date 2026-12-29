import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { MonographNode } from '../../types.js';
import { makeId } from '../../types.js';
import type { PipelinePhase } from '../types.js';
import {
  CJS_MJS_EXTS,
  extractCallSites,
  isSupportedExt,
  TS_JS_EXTS,
} from './call-site-extractors.js';
import {
  type BoundImport,
  buildAllImportMapsFromSource,
  type FileImports,
  linkModules,
} from './module-resolution.js';
import type { ParseOutput } from './parse.js';
import { ReceiverTypes } from './receiver-types.js';
import { emitEdge, prepareEdgeStmts } from './scope-resolution-edges.js';
import {
  buildClassMembers,
  buildEnclosingIndex,
  buildFunctionIndex,
  buildInterfaceIndex,
  buildLineOffsets,
  findEnclosingSymbolId,
} from './scope-resolution-function-index.js';
import { resolveTarget, type SymbolIndex } from './scope-resolution-target.js';
import { writeTypeEdges } from './type-edges.js';
import { UntracedImports } from './untraced-imports.js';
import { valueReferenceWriter } from './value-references.js';

// Re-export for external consumers
export {
  buildWorkspacePackageMap,
  clearWorkspacePackageMapCache,
  resolveModuleSpecifier,
} from './module-resolution.js';

// ── Output ────────────────────────────────────────────────────────────────────

export interface ScopeResolutionOutput {
  resolvedEdges: number;
  skippedDynamic: number;
  ambiguous: number;
  reexportEdges: number;
  orphanImportsRemoved: number;
  importsReconstructed: number;
}

// ── Phase definition ──────────────────────────────────────────────────────────

const NO_IMPORTS: FileImports = { bindings: new Map(), modules: new Map() };

/** What an `IMPORTS` edge says about a module that is not statically imported. */
const IMPORT_REASON = {
  static: null,
  require: 'require',
  dynamic: 'dynamic import',
  mock: 'vi.mock',
  reexport: null,
} as const;

export const scopeResolutionPhase: PipelinePhase<ScopeResolutionOutput> = {
  name: 'scope-resolution',
  deps: ['parse', 'cross-file'],
  async execute(ctx, deps) {
    const { symbolNodes, fileContents, moduleRecords } = deps.get('parse') as ParseOutput;

    let resolvedEdges = 0;
    let skippedDynamic = 0;
    let ambiguous = 0;

    const fileNodesByPath = new Map<string, MonographNode>();
    for (const node of symbolNodes) {
      if (node.label === 'File' && node.filePath) {
        fileNodesByPath.set(node.filePath, node);
      }
    }

    if (ctx.db) {
      const dbFileNodes = ctx.db
        .prepare(`SELECT id, file_path FROM nodes WHERE label = 'File'`)
        .all() as { id: string; file_path: string }[];
      for (const row of dbFileNodes) {
        if (row.file_path && !fileNodesByPath.has(row.file_path)) {
          fileNodesByPath.set(row.file_path, {
            id: row.id,
            label: 'File',
            name: row.file_path.split('/').pop() ?? row.file_path,
            normLabel: '',
            filePath: row.file_path,
            isExported: false,
          });
        }
      }
    }

    const knownFiles = new Set(fileNodesByPath.keys());
    const links = linkModules(ctx.repoPath, knownFiles, moduleRecords, fileContents);
    const allImportMaps = buildAllImportMapsFromSource(
      ctx.repoPath,
      fileNodesByPath,
      fileContents,
      links,
    );
    const { byFilePath: fnIndex } = buildFunctionIndex(ctx);
    const enclosingIndex = buildEnclosingIndex(ctx);
    const fileOfId = new Map<string, string>();
    for (const [filePath, names] of fnIndex) {
      for (const ids of names.values()) for (const id of ids) fileOfId.set(id, filePath);
    }
    const fileIdByPath = new Map<string, string>();
    for (const [fp, node] of fileNodesByPath) fileIdByPath.set(fp, node.id);
    const untraced = new UntracedImports(fnIndex, fileIdByPath);
    const index: SymbolIndex = {
      fnIndex,
      members: buildClassMembers(ctx),
      interfaces: buildInterfaceIndex(ctx),
      callables: enclosingIndex,
      exportOf: links.exportOf,
      types: new ReceiverTypes(
        (file) => moduleRecords.get(file)?.declarations,
        (file) => allImportMaps.get(fileIdByPath.get(file) ?? '') ?? NO_IMPORTS,
        links.exportOf,
        links.resolve,
      ),
      records: moduleRecords,
      importsOf: (file) => allImportMaps.get(fileIdByPath.get(file) ?? '') ?? NO_IMPORTS,
    };

    const edgeStmts = ctx.db ? prepareEdgeStmts(ctx.db) : null;
    const linkValues = ctx.db ? valueReferenceWriter(ctx.db, fnIndex) : null;
    const resolveAllCalls = ctx.db?.transaction(() => {
      for (const [filePath, fileNode] of fileNodesByPath) {
        const ext = extname(filePath).toLowerCase();
        if (!isSupportedExt(ext)) continue;

        const record = moduleRecords.get(filePath);
        const callSites = extractCallSites(filePath, fileNode.id, ext, record);
        const imports = allImportMaps.get(fileNode.id) ?? NO_IMPORTS;
        const lexical = TS_JS_EXTS.has(ext) || CJS_MJS_EXTS.has(ext);
        const hasValues = Boolean(record && record.values.length > 0);
        const through = new Set<BoundImport>();
        const reached = new Set<string>();

        if (callSites.length > 0 || hasValues) {
          let source: string | undefined = fileContents.get(filePath);
          if (source === undefined) {
            try {
              source = readFileSync(join(ctx.repoPath, filePath), 'utf-8');
            } catch {
              continue;
            }
          }

          const lineOffsets = buildLineOffsets(source);
          const enclosing = enclosingIndex.get(filePath);
          const caller = { filePath, imports, lexical };

          for (const site of callSites) {
            if (site.form === 'dynamic') {
              skippedDynamic++;
              continue;
            }

            const resolved = resolveTarget(site, caller, index);
            if (!resolved) continue;

            // Attribute the call to the function it sits in; fall back to the
            // file node for genuine module-top-level calls.
            const sourceId =
              findEnclosingSymbolId(enclosing, lineOffsets, site.offset, site.within) ??
              site.callerFileNodeId;

            for (const target of [resolved, ...(resolved.also ?? [])]) {
              const { targetId, how } = target;
              // A guess traces nothing: the import stays open for impact to report.
              if (how === 'name-only') ambiguous++;
              else {
                if (target.through) through.add(target.through);
                const targetFile = fileOfId.get(targetId);
                if (targetFile) reached.add(targetFile);
              }
              const result = edgeStmts
                ? emitEdge(edgeStmts, sourceId, targetId, how, target.union)
                : 'skipped';
              if (result === 'inserted' || result === 'upgraded') resolvedEdges++;
            }
          }
          // After the file's calls, which a value reference does not repeat.
          const from = { filePath, fileNodeId: fileNode.id, imports, lineOffsets };
          if (record && hasValues) linkValues?.({ ...from, callables: enclosing }, record.values);
        }
        if (lexical) {
          untraced.collect(filePath, imports, through, reached, record);
        }
      }
      if (ctx.db) untraced.write(ctx.db);
    });
    resolveAllCalls?.();

    let reexportEdges = 0;
    if (ctx.db) {
      // A pair a value reference already links stays as it is: it carries the
      // reason, and a second row would only count the same use twice.
      const insertRef = ctx.db.prepare(`
        INSERT OR IGNORE INTO edges (id, source_id, target_id, relation, confidence, confidence_score)
        SELECT @id, @source, @target, 'REFERENCES', 'EXTRACTED', 0.85
        WHERE NOT EXISTS (SELECT 1 FROM edges WHERE source_id = @source AND +target_id = @target
          AND +relation = 'REFERENCES')
      `);
      const insertReexports = ctx.db.transaction(() => {
        for (const [filePath, record] of moduleRecords) {
          const fileNode = fileNodesByPath.get(filePath);
          if (!fileNode) continue;
          const topLevelImports = new Set<string>();
          for (const imp of record.imports) {
            if (!imp.range) topLevelImports.add(imp.local);
          }
          for (const entry of record.exports) {
            // `export { a } from ..`, and a name imported and exported again.
            const passedOn =
              entry.specifier !== undefined
                ? entry.imported !== '*'
                : entry.local !== undefined && topLevelImports.has(entry.local);
            if (!passedOn) continue;
            const definition = links.exportOf(filePath, entry.name);
            if (!definition?.name) continue;
            const ids = fnIndex.get(definition.file)?.get(definition.name);
            if (!ids || ids.length === 0) continue;
            const targetId =
              ids.length === 1 ? ids[0] : (ids.find((id) => id.endsWith('_function')) ?? ids[0]);
            const edgeId = makeId(fileNode.id, targetId, 'reexport_ref');
            try {
              insertRef.run({ id: edgeId, source: fileNode.id, target: targetId });
              reexportEdges++;
            } catch {
              /* duplicate */
            }
          }
        }
      });
      insertReexports();
      // After the re-export references, which a type reference does not repeat.
      writeTypeEdges(
        ctx.db,
        links,
        fileIdByPath,
        (fileId) => allImportMaps.get(fileId) ?? NO_IMPORTS,
      );
    }

    let orphanImportsRemoved = 0;
    if (ctx.db) {
      const result = ctx.db
        .prepare(`
          DELETE FROM edges WHERE id IN (
            SELECT e.id FROM edges e
            JOIN nodes t ON e.target_id = t.id
            WHERE e.relation = 'IMPORTS' AND t.label = 'Variable'
          )
        `)
        .run();
      orphanImportsRemoved = result.changes;
    }

    let importsReconstructed = 0;
    if (ctx.db) {
      const insertImport = ctx.db.prepare(`
        INSERT OR IGNORE INTO edges
          (id, source_id, target_id, relation, confidence, confidence_score, reason)
        VALUES (?, ?, ?, 'IMPORTS', 'EXTRACTED', 0.9, ?)
      `);

      const insertAll = ctx.db.transaction(() => {
        for (const [fileNodeId, { modules }] of allImportMaps) {
          for (const [targetPath, kind] of modules) {
            const targetFileId = fileIdByPath.get(targetPath);
            if (!targetFileId || targetFileId === fileNodeId) continue;
            const edgeId = makeId(fileNodeId, targetFileId, 'imports_file');
            try {
              insertImport.run(edgeId, fileNodeId, targetFileId, IMPORT_REASON[kind]);
              importsReconstructed++;
            } catch {
              /* duplicate */
            }
          }
        }
      });
      insertAll();
    }

    return {
      resolvedEdges,
      skippedDynamic,
      ambiguous,
      reexportEdges,
      orphanImportsRemoved,
      importsReconstructed,
    };
  },
};
