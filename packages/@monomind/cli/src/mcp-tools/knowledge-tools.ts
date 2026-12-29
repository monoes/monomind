/**
 * MCP Knowledge Tools — Second Brain document ingest and search
 */

import { GLOBAL_BRAIN_SENTINEL } from '../knowledge/document-store.js';
import {
  combineSearchMethods,
  type SearchMethodReport,
  unembeddedWarning,
} from '../knowledge/search-method.js';
import { storeFailureOf } from '../memory/memory-crud-shared.js';
import { markKnowledgeResults } from '../utils/quoted-material.js';
import { captureResourceTools } from './capture-resource-tools.js';
import { checkIngestPath, checkRemovePath } from './knowledge-paths.js';
import { refusedSearchArgs } from './knowledge-search-args.js';
import { KNOWLEDGE_SEARCH_OUTPUT_SCHEMA } from './output-schemas.js';
import type { MCPTool, MCPToolResult } from './types.js';

const knowledgeIngest: MCPTool = {
  name: 'knowledge_ingest',
  description:
    'Ingest a file or directory into the Second Brain knowledge base for semantic search.',
  category: 'knowledge',
  tags: ['documents', 'ingest', 'second-brain'],
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File or directory path to ingest' },
      scope: { type: 'string', description: 'Knowledge scope (default: shared)' },
    },
    required: ['path'],
  },
  handler: async (input): Promise<MCPToolResult> => {
    const pathCheck = checkIngestPath(input.path, String(input.scope || 'shared'));
    if (!pathCheck.valid) {
      return {
        content: [
          { type: 'text', text: JSON.stringify({ success: false, error: pathCheck.error }) },
        ],
        isError: true,
      };
    }

    const { ingestDocument, ingestDirectory } = await import('../knowledge/document-pipeline.js');
    const fs = await import('node:fs');
    const pathMod = await import('node:path');

    const target = pathMod.resolve(pathCheck.sanitized!);
    const scope = String(input.scope || 'shared');
    const unembedded = (count = 0) => ({
      unembeddedChunks: count,
      ...(count ? { warning: unembeddedWarning(count) } : {}),
    });

    try {
      const stat = fs.statSync(target);
      const { getProjectRoot } = await import('../memory/memory-bridge.js');
      const { rememberNamed } = await import('../knowledge/document-exclusion.js');
      const { effectiveRoot } = await import('../knowledge/document-store.js');
      rememberNamed(effectiveRoot(scope, getProjectRoot()), scope, target);
      if (stat.isDirectory()) {
        // getProjectRoot(), not cwd — the file branch below already defaults to
        // it, and an MCP server's cwd is whatever the client chose. Passing cwd
        // here sent directory-ingest metadata to a different root than
        // file-ingest and than search, splitting one brain into two.
        const result = await ingestDirectory(target, scope, { rootDir: getProjectRoot() });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                filesProcessed: result.filesProcessed,
                filesSkipped: result.filesSkipped,
                totalChunks: result.totalChunks,
                ...unembedded(result.unembeddedChunks),
                forgotten: result.forgotten?.length,
                excluded: result.excluded,
                skippedFiles: result.results
                  .filter((r) => r.skipped && !r.unchanged && r.error)
                  .map(({ filePath, error }) => ({ filePath, reason: error })),
                unreadableDirectories: result.unreadableDirectories,
                forgetSkipped: result.forgetSkipped,
                errors: result.errors,
              }),
            },
          ],
        };
      } else {
        const result = await ingestDocument(target, scope);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: !result.error || result.skipped,
                filePath: result.filePath,
                chunksIndexed: result.chunksIndexed,
                ...unembedded(result.unembeddedChunks),
                skipped: result.skipped,
                unreadable: result.unreadable,
                retired: result.retired,
                error: result.error,
              }),
            },
          ],
        };
      }
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: String(err) }) }],
        isError: true,
      };
    }
  },
};

const knowledgeSearch: MCPTool = {
  name: 'knowledge_search',
  description:
    'Search the Second Brain (docs, memory facts, rules, patterns), rank-fused. Not code graph (use monograph_impact). Rate ids via memory_feedback.',
  category: 'knowledge',
  tags: ['documents', 'search', 'second-brain', 'rag'],
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query' },
      scope: { type: 'string', description: 'Scope (default: shared)' },
      limit: { type: 'number', description: 'Max results (default: 10)' },
      minScore: { type: 'number', description: 'Min score' },
      surfaces: {
        type: 'array',
        items: { type: 'string' },
        description: 'Override: chunks,kg,rules,memory',
      },
      store: {
        type: 'string',
        description: "'project'|'global'|'all' (default)",
      },
      includeSuperseded: {
        type: 'boolean',
        description: 'Include superseded versions/facts',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Path prefix allow-list',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Capture tag allow-list',
      },
    },
    required: ['query'],
  },
  outputSchema: KNOWLEDGE_SEARCH_OUTPUT_SCHEMA,
  handler: async (input): Promise<MCPToolResult> => {
    const { searchKnowledge } = await import('../knowledge/document-pipeline.js');
    const { buildRetrievalReport, routeQuery, surfacesFor, SURFACE_IDS } = await import(
      '../memory/query-router.js'
    );
    type SurfaceOutcome = import('../memory/query-router.js').SurfaceOutcome;

    const refused = refusedSearchArgs(input);
    if (refused) return refused;

    try {
      const query = String(input.query);
      const limit = input.limit ? Number(input.limit) : 10;
      const route = routeQuery(query);
      const explicitSurfaces =
        Array.isArray(input.surfaces) && (input.surfaces as string[]).length
          ? (input.surfaces as string[])
          : null;
      const surfaces: string[] = explicitSurfaces ?? surfacesFor(route);

      const store = (input.store ?? 'all') as 'project' | 'global' | 'all';
      const paths = input.paths as string[] | undefined;
      const tags = input.tags as string[] | undefined;
      const docFilter =
        paths !== undefined || tags !== undefined
          ? {
              ...(paths !== undefined ? { path: paths } : {}),
              ...(tags !== undefined ? { tag: tags } : {}),
            }
          : undefined;
      const filterActive = docFilter !== undefined;

      // How the document search really ran: keyword must not pass as semantic.
      let chunkMethod: SearchMethodReport = {};
      const chunkOpts = {
        scope: input.scope ? String(input.scope) : undefined,
        limit,
        minScore: input.minScore == null ? undefined : Number(input.minScore),
        store,
        includeSuperseded: input.includeSuperseded === true,
        ...(docFilter ? { filter: docFilter } : {}),
        onMethod: (report: typeof chunkMethod) => {
          chunkMethod = report;
        },
      };

      const bridge = await import('../memory/memory-bridge.js');
      const kg = await import('../memory/memory-kg.js');
      // store:'global' searches only the personal brain; metadata filters
      // (paths/tags) apply only to documents since kg/rules/memory carry none.
      const projectSurfaces = store !== 'global' && !filterActive;
      // One surface failing must not erase the others' results, and must not
      // be reported as "nothing found" — each is settled independently and its
      // real outcome recorded below.
      const attempt = async <T>(
        run: () => Promise<T>,
      ): Promise<{ value: T } | { error: string }> => {
        try {
          return { value: await run() };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      };
      const [excerptsRes, graphRes, rulesRes, memoriesRes] = await Promise.all([
        surfaces.includes('chunks')
          ? attempt(() => searchKnowledge(query, chunkOpts))
          : Promise.resolve(null),
        projectSurfaces && surfaces.includes('kg')
          ? attempt(() =>
              kg.kgSearch({
                query,
                limit: 6,
                includeHistory: chunkOpts.includeSuperseded,
                followSources: true,
              }),
            )
          : Promise.resolve(null),
        projectSurfaces && surfaces.includes('rules')
          ? attempt(() =>
              bridge.bridgeSearchEntries({ query, namespace: 'rules', limit: 3, threshold: 0.35 }),
            )
          : Promise.resolve(null),
        projectSurfaces && surfaces.includes('memory')
          ? attempt(async () => {
              const [patterns, defaults] = await Promise.all([
                bridge.bridgeSearchEntries({ query, namespace: 'patterns', limit: 3 }),
                bridge.bridgeSearchEntries({ query, namespace: 'default', limit: 3 }),
              ]);
              if (!patterns && !defaults) return null;
              const patternResults = patterns?.results ?? [];
              const defaultResults = defaults?.results ?? [];
              const seen = new Set<string>();
              const combined = [...patternResults, ...defaultResults]
                .filter((r) => {
                  if (seen.has(r.id)) return false;
                  seen.add(r.id);
                  return true;
                })
                .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
                .slice(0, 3);
              return {
                ...(patterns ?? defaults)!,
                ...combineSearchMethods([patterns, defaults]),
                success: Boolean(patterns?.success || defaults?.success),
                results: combined,
                patternResults,
                defaultResults,
              };
            })
          : Promise.resolve(null),
      ]);
      const chunkExcerpts = excerptsRes && 'value' in excerptsRes ? excerptsRes.value : [];
      const graph = graphRes && 'value' in graphRes ? graphRes.value : null;
      const rules = rulesRes && 'value' in rulesRes ? rulesRes.value : null;
      const memories = memoriesRes && 'value' in memoriesRes ? memoriesRes.value : null;

      // Entities whose relations are not (yet) in the graph — kgSearch returns
      // them as `seeds`, and fusing only triplets dropped them entirely, so a
      // kg-only search over a graph with one standalone entity returned zero.
      const entities = (graph?.seeds ?? []).filter(
        (s) => !(graph?.triplets ?? []).some((t) => t.source === s.name || t.target === s.name),
      );

      // What each surface actually did — requested vs executed vs failed vs
      // unsupported, with the retrieval method the bridge really used.
      const scope = { store } as const;
      const outcome = (
        surface: import('../memory/query-router.js').KnowledgeSurface,
        requested: boolean,
        settled: { error: string } | { value: unknown } | null,
        results: number,
        extra: Partial<SurfaceOutcome> = {},
      ): SurfaceOutcome => {
        if (!requested) return { surface, status: 'not_requested' };
        if (settled && 'error' in settled)
          return { surface, status: 'failed', scope, detail: settled.error };
        return { surface, status: results > 0 ? 'executed' : 'empty', scope, results, ...extra };
      };
      const bridgeMeta = (
        r: { searchMethod?: string; fallbackReason?: string; fallbackDetail?: string } | null,
      ): Partial<SurfaceOutcome> => ({
        ...(r?.searchMethod ? { method: r.searchMethod } : {}),
        ...(r?.fallbackReason ? { fallbackReason: r.fallbackReason } : {}),
        ...(r?.fallbackDetail ? { fallbackDetail: r.fallbackDetail } : {}),
      });
      const sideOutcome = (
        surface: import('../memory/query-router.js').KnowledgeSurface,
        key: 'kg' | 'rules' | 'memory',
        settled: { error: string } | { value: unknown } | null,
        results: number,
        extra: Partial<SurfaceOutcome> = {},
      ): SurfaceOutcome => {
        if (!surfaces.includes(key)) return { surface, status: 'not_requested' };
        if (filterActive)
          return {
            surface,
            status: 'unsupported',
            detail:
              'Metadata filters (paths/tags) apply to documents only — this surface carries no path or tags and returned nothing.',
          };
        if (store === 'global')
          return {
            surface,
            status: 'unsupported',
            detail:
              "store:'global' searches only the personal document brain — project-scoped surfaces are not part of it.",
          };
        return outcome(surface, true, settled, results, extra);
      };
      const outcomes: SurfaceOutcome[] = [
        outcome(
          SURFACE_IDS.chunks,
          surfaces.includes('chunks'),
          excerptsRes,
          chunkExcerpts.length,
          bridgeMeta(chunkMethod),
        ),
        sideOutcome(
          SURFACE_IDS.kg,
          'kg',
          graphRes,
          entities.length + (graph?.triplets?.length ?? 0),
          {
            // The seed retrieval kgSearch actually ran, not the one its name
            // suggests: a keyword fallback reported as vector search is the
            // overclaim this field exists to prevent. kgSearch names it `method`
            // (it is the graph's own answer, not a bridge passthrough).
            ...(graph?.method ? { method: graph.method } : {}),
            ...(graph?.fallbackReason ? { fallbackReason: graph.fallbackReason } : {}),
            ...(graph?.fallbackDetail ? { fallbackDetail: graph.fallbackDetail } : {}),
            ...(graph?.truncated ? { truncated: true } : {}),
            ...(graph?.error ? { detail: graph.error } : {}),
          },
        ),
        sideOutcome(
          SURFACE_IDS.rules,
          'rules',
          rulesRes,
          rules?.results?.length ?? 0,
          bridgeMeta(rules),
        ),
        sideOutcome(
          SURFACE_IDS.memory,
          'memory',
          memoriesRes,
          memories?.results?.length ?? 0,
          bridgeMeta(memories),
        ),
        // Never searched here by design; named so a code question cannot read
        // as "we looked and found nothing".
        {
          surface: 'code_graph',
          status: 'unsupported',
          detail: route.codeQuery
            ? 'This looks like a code-structure question. Knowledge search does not read parsed code — use monograph_query / monograph_impact / monograph_neighbors.'
            : 'Knowledge search does not read parsed code; use the monograph_* tools.',
        },
      ];
      const retrieval = buildRetrievalReport(outcomes);

      // Rank-fuse heterogeneous lists (raw scores aren't comparable); a fact
      // that cites a document chunk points at it (#907).
      const { fuseWithGraphSources } = await import('../knowledge/graph-sources.js');
      const {
        results: fused,
        added,
        graphSources,
      } = await fuseWithGraphSources(
        query,
        [
          {
            surface: 'chunks',
            items: chunkExcerpts.map((e) => ({
              ...e,
              id: e.id || `${e.filePath}#${e.chunkIndex}`,
              kind: 'excerpt' as const,
            })),
          },
          {
            surface: 'kg',
            items: (graph?.triplets ?? []).map((t, i) => ({
              ...t,
              id: `kg:${i}:${t.source}|${t.relation}|${t.target}`,
              kind: 'triplet' as const,
            })),
          },
          {
            surface: 'kg',
            items: entities.map((s) => ({
              id: `kgent:${s.id || s.name}`,
              kind: 'entity' as const,
              name: s.name,
              entityType: s.type,
              text: s.description,
              score: s.score,
            })),
          },
          {
            surface: 'rules',
            items: (rules?.results ?? []).map((r) => ({
              id: r.id,
              kind: 'rule' as const,
              key: r.key,
              text: r.content,
              importance: 0.7,
            })),
          },
          ...(explicitSurfaces === null && route.surfaces.includes('memory')
            ? [
                {
                  surface: 'memory' as const,
                  items: (memories?.patternResults ?? []).map((r) => ({
                    id: r.id,
                    kind: 'memory' as const,
                    key: r.key,
                    text: r.content,
                  })),
                },
                {
                  surface: 'memory' as const,
                  fallback: true,
                  items: (memories?.defaultResults ?? []).map((r) => ({
                    id: r.id,
                    kind: 'memory' as const,
                    key: r.key,
                    text: r.content,
                  })),
                },
              ]
            : [
                {
                  surface: 'memory' as const,
                  fallback: explicitSurfaces === null && !route.surfaces.includes('memory'),
                  items: (memories?.results ?? []).map((r) => ({
                    id: r.id,
                    kind: 'memory' as const,
                    key: r.key,
                    text: r.content,
                  })),
                },
              ]),
        ],
        route,
        limit,
        chunkOpts,
        graph,
      );

      const { recordSearchUsage } = await import('../memory/search-usage.js');
      // How the documents were searched speaks for the call, as in the dashboard route.
      const ran =
        chunkMethod.searchMethod ?? rules?.searchMethod ?? memories?.searchMethod ?? graph?.method;
      await recordSearchUsage('knowledge_search', ran, fused);

      // A store that cannot be used must not read as one with no results.
      const storeErrors = [
        ...(store === 'global' ? [] : [undefined]),
        ...(store === 'project' ? [] : [GLOBAL_BRAIN_SENTINEL]),
      ]
        .map((dbPath) => storeFailureOf(bridge, dbPath))
        .filter((failure) => failure !== null);
      const failed = storeErrors.length > 0 && fused.length === 0;

      const marked = markKnowledgeResults(fused as Record<string, unknown>[]);
      const payload = {
        success: !failed,
        ...(failed ? { error: storeErrors.join(' ') } : {}),
        ...(storeErrors.length ? { storeErrors } : {}),
        count: fused.length,
        routing: {
          surfaces,
          store,
          confident: route.confident,
          codeQuery: route.codeQuery,
        },
        retrieval,
        ...(graphSources ? { graphSources } : {}),
        ...(marked.quotedMaterial ? { quotedMaterial: marked.quotedMaterial } : {}),
        results: marked.results,
        ...(marked.quotedMaterialEnd ? { quotedMaterialEnd: marked.quotedMaterialEnd } : {}),
        // Back-compat: excerpt-only view for existing consumers. Id/metadata
        // projection only — `results` already carries the full chunk text, so
        // repeating it here doubled the payload of every search response.
        excerpts: [...chunkExcerpts, ...added].map((e) => ({
          id: e.id || `${e.filePath}#${e.chunkIndex}`,
          filePath: e.filePath,
          chunkIndex: e.chunkIndex,
          score: e.similarity,
          global: e.scope === 'global',
        })),
      };

      return {
        ...(failed ? { isError: true } : {}),
        ...(!failed ? { structuredContent: payload } : {}),
        content: [
          {
            type: 'text',
            text: JSON.stringify(payload),
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: String(err) }) }],
        isError: true,
      };
    }
  },
};

const knowledgeRemove: MCPTool = {
  name: 'knowledge_remove',
  description:
    'Forget an indexed document and delete its data until re-ingested. Errors if not indexed.',
  category: 'knowledge',
  tags: ['documents', 'remove', 'second-brain'],
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Indexed document path, as knowledge_search reports it',
      },
      scope: { type: 'string', description: 'Knowledge scope (default: shared)' },
      global: {
        type: 'boolean',
        description: 'Remove from the global brain, not this project',
      },
      purge: {
        type: 'boolean',
        description: 'Also compact the store',
      },
      confirm: {
        type: 'string',
        description:
          'One-time confirmation code returned by a prior purge request over HTTP/WebSocket',
      },
    },
    required: ['path'],
  },
  handler: async (input): Promise<MCPToolResult> => {
    const isGlobal = input.global === true;
    if (isGlobal && input.purge === true) {
      const error = 'purge with global is CLI-only: monomind doc remove --global --purge';
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: false, error }) }],
        isError: true,
      };
    }
    const pathCheck = checkRemovePath(input.path, isGlobal);
    if (!pathCheck.valid) {
      // A document outside the project is usually in the global brain.
      const { otherStoreHint } = await import('./knowledge-remove-hint.js');
      const hint =
        typeof input.path === 'string' && !isGlobal
          ? otherStoreHint((await import('node:path')).resolve(input.path), false)
          : '';
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: false, error: `${pathCheck.error}${hint}` }),
          },
        ],
        isError: true,
      };
    }

    const { getKnowledgeRoot, listDocuments, removeDocument } = await import(
      '../knowledge/document-pipeline.js'
    );
    const { getProjectRoot } = await import('../memory/memory-bridge.js');
    const { getProjectCwd } = await import('../utils/paths.js');
    const pathMod = await import('node:path');

    const scope = isGlobal ? 'global' : String(input.scope || 'shared');
    // The scope decides the store — see the same fix in `doc remove`.
    const root = getKnowledgeRoot(scope, getProjectRoot());
    const raw = pathCheck.sanitized!;
    const primary = pathMod.resolve(getProjectCwd(), raw);
    const fallback = pathMod.isAbsolute(raw) ? undefined : pathMod.resolve(raw);

    try {
      const indexed = listDocuments(root, scope);
      const isIndexed = (candidate: string) =>
        indexed.some((d) => pathMod.resolve(d.filePath) === candidate);
      const target =
        !isIndexed(primary) && fallback && fallback !== primary && isIndexed(fallback)
          ? fallback
          : primary;
      // The boundary for every store: only an indexed record is removed.
      if (!isIndexed(target)) {
        const { otherStoreHint } = await import('./knowledge-remove-hint.js');
        const hint =
          otherStoreHint(primary, isGlobal) ||
          (fallback && fallback !== primary ? otherStoreHint(fallback, isGlobal) : '');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: false,
                error: `Not indexed under scope '${scope}': ${input.path}${hint}`,
                indexedCount: indexed.length,
              }),
            },
          ],
          isError: true,
        };
      }

      const report = await removeDocument(target, scope, root, { purge: input.purge === true });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: !report.error,
              filePath: target,
              scope,
              store: isGlobal ? 'global' : 'project',
              ...report,
              ...(report.error
                ? { note: 'Hidden from search; run `monomind doc gc --apply` to delete the rest.' }
                : {}),
            }),
          },
        ],
        ...(report.error ? { isError: true } : {}),
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: String(err) }) }],
        isError: true,
      };
    }
  },
};

export const knowledgeTools: MCPTool[] = [
  knowledgeIngest,
  knowledgeSearch,
  knowledgeRemove,
  // GLU-07: browsing and reading the `capture://` resources — see
  // capture-resource-tools.ts for why the resource surface needs tools too.
  ...captureResourceTools,
];
