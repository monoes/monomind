import { readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { ExtractionCache } from '../../cache/extraction-cache.js';
import { LANGUAGE_EXTENSIONS } from '../../parsers/language-parsers.js';
import { isSupportedExtension, parseFile } from '../../parsers/loader.js';
import type { ModuleRecord } from '../../parsers/module-record.js';
import { monomindDir } from '../../setup-dir.js';
import { insertEdges } from '../../storage/edge-store.js';
import { insertNodes } from '../../storage/node-store.js';
import type { MonographEdge, MonographNode } from '../../types.js';
import { symbolId } from '../../types.js';
import type { PipelinePhase } from '../types.js';
import type { StructureOutput } from './structure.js';

export interface ParseOutput {
  symbolNodes: MonographNode[];
  allEdges: MonographEdge[];
  parseErrors: string[];
  fileContents: Map<string, string>;
  /** Imports and exports of every JavaScript and TypeScript file, cached ones included. */
  moduleRecords: Map<string, ModuleRecord>;
  cacheStats: { hits: number; misses: number };
}

/** Rows per insert call; one progress event is emitted per chunk. */
const INSERT_CHUNK = 2000;

export const parsePhase: PipelinePhase<ParseOutput> = {
  name: 'parse',
  deps: ['structure'],
  async execute(ctx, deps) {
    const { fileNodes } = deps.get('structure') as StructureOutput;
    const symbolNodes: MonographNode[] = [];
    const allEdges: MonographEdge[] = [];
    const parseErrors: string[] = [];
    const fileContents = new Map<string, string>();
    const moduleRecords = new Map<string, ModuleRecord>();
    let processed = 0;
    let cacheHits = 0;
    let cacheMisses = 0;

    const cache = new ExtractionCache(join(monomindDir(ctx.repoPath), 'parse-cache'));

    for (const fileNode of fileNodes) {
      const absPath = fileNode.filePath ? `${ctx.repoPath}/${fileNode.filePath}` : '';
      const ext = extname(absPath).toLowerCase();
      if (ext === '.md' || ext === '.markdown') {
        processed++;
        continue;
      }

      // Only a file a parser would read is missing from the graph.
      const parsed = isSupportedExtension(ext) || Boolean(LANGUAGE_EXTENSIONS[ext]);
      const unreadable = (err: unknown) => {
        if (!parsed) return;
        const code = (err as NodeJS.ErrnoException)?.code;
        const detail = code || (err instanceof Error ? err.message : String(err));
        parseErrors.push(`${fileNode.filePath}: unreadable (${detail})`);
      };
      // Taken before any read: the size limit applies to cached files too, and
      // the cache records the version of the file that was actually parsed.
      let stamp: { mtimeMs: number; size: number };
      try {
        stamp = statSync(absPath);
      } catch (err) {
        unreadable(err);
        continue;
      }
      if (stamp.size > ctx.options.maxFileSizeBytes) {
        if (parsed) parseErrors.push(`${fileNode.filePath}: skipped (too large)`);
        continue;
      }

      // Fast path: mtime+size check avoids reading file content entirely.
      // Skipped entirely under --force so a force rebuild is a genuine from-scratch
      // parse, not a replay of whatever extraction the cache happens to hold.
      const cached = ctx.options.force ? null : cache.getWithStat(absPath);
      if (cached) {
        symbolNodes.push(...cached.nodes);
        allEdges.push(...cached.edges);
        parseErrors.push(...(cached.parseErrors ?? []));
        if (cached.module) moduleRecords.set(fileNode.filePath ?? absPath, cached.module);
        cacheHits++;
      } else {
        let source: string;
        try {
          source = readFileSync(absPath, 'utf-8');
        } catch (err) {
          unreadable(err);
          continue;
        }
        fileContents.set(fileNode.filePath ?? absPath, source);
        const result = await parseFile(absPath, source, fileNode.filePath ?? '');
        const fileSymbols: MonographNode[] = [...result.nodes];
        const fileEdges: MonographEdge[] = [...result.edges];
        parseErrors.push(...result.parseErrors);
        if (result.module) moduleRecords.set(fileNode.filePath ?? absPath, result.module);

        if (ext === '.cs') {
          const csNamespaces = extractCsharpNamespaces(source, fileNode.filePath ?? '');
          for (const ns of csNamespaces) {
            fileSymbols.push({
              id: symbolId({
                filePath: ns.filePath,
                scope: [],
                name: ns.name,
                kind: 'Namespace',
              }),
              name: ns.name,
              label: 'Namespace',
              normLabel: 'namespace',
              filePath: ns.filePath,
              startLine: ns.line,
              isExported: true,
            } as import('../../types.js').MonographNode);
          }
        }

        // A grammar that failed to load may load next time: don't keep that result.
        if (!result.parseErrors.some((e) => e.includes('grammar load failed'))) {
          try {
            const fileHash = cache.hashContent(source);
            const { parseErrors: warnings, module } = result;
            const from = { stamp, parseErrors: warnings, module };
            cache.setDeferred(absPath, fileHash, fileSymbols, fileEdges, from);
          } catch {
            /* non-fatal */
          }
        }
        symbolNodes.push(...fileSymbols);
        allEdges.push(...fileEdges);
        cacheMisses++;
      }
      processed++;

      if (processed % 50 === 0) {
        ctx.onProgress?.({
          phase: 'parse',
          filesProcessed: processed,
          totalFiles: fileNodes.length,
        });
      }
    }

    cache.flush();

    if (ctx.db) {
      const db = ctx.db;
      // Insert EVERY extracted node/edge, cache hits included: the build starts
      // from an empty graph (see resetGraph), and the cache is only a parse
      // accelerator, flushed before the build commits.
      const nodesToInsert = symbolNodes;
      const knownIds = new Set(symbolNodes.map((n) => n.id));
      const edgesToInsert = allEdges.filter((e) => knownIds.has(e.targetId));

      // Heartbeat: a large cached insert can run for minutes with no other output
      // (#680), so report every chunk — a healthy build must not look hung.
      const reportInsert = (kind: 'nodes' | 'edges', done: number, total: number) =>
        ctx.onProgress?.({
          phase: 'parse',
          filesProcessed: processed,
          totalFiles: fileNodes.length,
          message: `inserted ${done}/${total} ${kind}`,
        });
      const writeAll = db.transaction(() => {
        for (let i = 0; i < nodesToInsert.length; i += INSERT_CHUNK) {
          insertNodes(db, nodesToInsert.slice(i, i + INSERT_CHUNK));
          reportInsert(
            'nodes',
            Math.min(i + INSERT_CHUNK, nodesToInsert.length),
            nodesToInsert.length,
          );
        }
        for (let i = 0; i < edgesToInsert.length; i += INSERT_CHUNK) {
          insertEdges(db, edgesToInsert.slice(i, i + INSERT_CHUNK));
          reportInsert(
            'edges',
            Math.min(i + INSERT_CHUNK, edgesToInsert.length),
            edgesToInsert.length,
          );
        }
      });
      writeAll();
    }

    if (cacheHits > 0) {
      ctx.onProgress?.({
        phase: 'parse',
        filesProcessed: processed,
        totalFiles: fileNodes.length,
        message: `cache: ${cacheHits} hits, ${cacheMisses} misses (${symbolNodes.length} nodes inserted)`,
      });
    }

    return {
      symbolNodes,
      allEdges,
      parseErrors,
      fileContents,
      moduleRecords,
      cacheStats: { hits: cacheHits, misses: cacheMisses },
    };
  },
};

export function extractCsharpNamespaces(
  source: string,
  filePath: string,
): Array<{ name: string; label: 'Namespace'; filePath: string; line: number }> {
  const results: Array<{ name: string; label: 'Namespace'; filePath: string; line: number }> = [];
  const re = /^[ \t]*namespace\s+([\w.]+)\s*[{;]/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const charsBefore = source.slice(0, m.index);
    const line = (charsBefore.match(/\n/g)?.length ?? 0) + 1;
    results.push({ name: m[1]!, label: 'Namespace', filePath, line });
  }
  return results;
}
