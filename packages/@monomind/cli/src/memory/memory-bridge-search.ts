/**
 * Memory Bridge — the read/search path: bridgeSearchEntries (vector and
 * keyword results fused into one ranking, age ranking and superseded-knowledge
 * filtering, cross-encoder reranking). Split out of memory-bridge.ts, which
 * re-exports it.
 */

import type { DocumentMeta } from '../knowledge/document-types.js';
import type { LibraryFilter } from '../knowledge/library.js';
import { embeddingUnavailableDetail } from '../utils/stale-runtimes.js';
import { dropPastCutoff, lastUsedAt, rankByAge, withOrderScores } from './memory-bridge-age.js';
import {
  _embedder,
  _reranker,
  _rerankerPromise,
  embedQuery,
  getBackend,
  loadReranker,
  noteStoreError,
  rerankerDisabled,
  rerankResults,
} from './memory-bridge-backend.js';
import {
  activeBridgeEmbeddingSpec,
  blendScore,
  capResultContent,
  entryWeights,
  getAutomemConfig,
  logBridgeError,
  resolveEmbeddingTier,
} from './memory-bridge-core.js';
import {
  fuseHits,
  keepRankScale,
  pageWithExactKey,
  type SearchHit,
  searchFloors,
  type VectorHit,
} from './memory-bridge-fusion.js';
import { keywordMatches } from './memory-bridge-keyword.js';
import { GLOBAL_BRAIN, getGlobalBrainDir, getProjectRoot } from './memory-bridge-paths.js';
import { distinctBy } from './text-tokens.js';

/** Whether entries here still carry vectors of a model no longer in use, which
 *  no query can match until `memory backfill` embeds them again. */
async function hasOtherModelVectors(
  // biome-ignore lint/suspicious/noExplicitAny: backend shape is dynamic
  backend: any,
  namespace?: string,
  liveDocHashes?: string[],
): Promise<boolean> {
  if (!namespace) return false;
  const model = activeBridgeEmbeddingSpec().id;
  try {
    return (await backend.embeddingCoverage(namespace, liveDocHashes, model)).otherModel > 0;
  } catch (e) {
    logBridgeError('hasOtherModelVectors', e); /* only the reason is less exact */
    return false;
  }
}

export async function bridgeSearchEntries(options: {
  query: string;
  namespace?: string;
  limit?: number;
  /** Minimum score for both methods: cosine for a vector hit, query coverage
   *  for a keyword hit. Omit for each method's default (`searchFloors`). */
  threshold?: number;
  dbPath?: string;
  /** Skip cross-encoder reranking even if the model is loaded. */
  skipRerank?: boolean;
  /** When true, stored earlier versions of indexed documents are kept in the
   *  results (flagged by the caller). Default false: current versions only. */
  includeSuperseded?: boolean;
  /** Project root to read document metadata from for the knowledge-superseded
   *  check (default: getProjectRoot(), i.e. process.cwd()-derived). Callers
   *  operating on an explicit project directory that differs from cwd — e.g.
   *  searchKnowledge({ rootDir }) — must pass the SAME root here, or every
   *  freshly-ingested doc in that directory reads as superseded (its content
   *  hash won't be found in metadata read from the wrong place) and gets
   *  filtered out despite matching the query. */
  rootDir?: string;
  /** Epoch milliseconds to answer by (#899): past it the search returns the
   *  best hits found so far, with `partial` set. */
  deadlineAt?: number;
  /** Query-time document metadata filter (fail-closed allow-list). Applied
   *  inside candidate selection via `liveDocHashes`. */
  docFilter?: LibraryFilter;
  /** Project root used to resolve relative `docFilter.path` prefixes (defaults
   *  to `getProjectRoot()`). Kept separate from `rootDir`, which may be the
   *  global brain directory. */
  filterRootDir?: string;
}): Promise<{
  success: boolean;
  /** Best first. `method` says what found a hit and what `score` measures;
   *  `rankScore` is the value to merge results of several searches by;
   *  `orderScore` is what ordered this page (`rankScore`, less for age). */
  results: (Omit<SearchHit, '_lastUsed'> & { orderScore: number })[];
  searchTime: number;
  /** What actually ran, never what was requested. 'keyword-fallback' means the
   *  vector path was attempted and did not produce the results. */
  searchMethod?: 'semantic' | 'keyword' | 'keyword-fallback';
  /** Whether a cross-encoder reranker was applied to the final results. */
  reranked?: boolean;
  /** The deadline stopped the search before every entry was looked at. */
  partial?: boolean;
  /** Why the vector path did not serve these results (absent when it did). */
  fallbackReason?:
    | 'no-embedding-model'
    | 'empty-query'
    | 'embedding-failed'
    | 'other-model-vectors'
    | 'no-semantic-matches';
  /** Why no embedding model could be used, and what to run about it. */
  fallbackDetail?: string;
  error?: string;
} | null> {
  const backend = await getBackend(options.dbPath);
  if (!backend) return null;

  try {
    const { query: queryStr, limit = 10 } = options;
    // CLI callers pass 'all' as a no-filter sentinel — never treat it as a literal namespace
    const namespace =
      options.namespace && options.namespace !== 'all' ? options.namespace : undefined;
    const startTime = Date.now();

    // ── Knowledge removal support (issue #106) ──────────────────────
    // Pre-compute live document hashes for knowledge namespaces so we can
    // (a) have the store leave superseded rows out of every query (#896),
    // (b) filter again after retrieval — ensuring removed documents are
    //     invisible to EVERY caller, not just searchKnowledge.
    // Dynamic import breaks the circular dependency: document-pipeline
    // imports getProjectRoot from this module.
    let _knowledgeLive: Set<string> | null = null;
    let _knowledgeHasMeta = false;
    let _isSupersededKey:
      | ((key: string, live: Set<string>, metaPresent: boolean) => boolean)
      | null = null;
    let _docPredicate: ((meta: DocumentMeta) => boolean) | undefined;
    let _filterActive = false;

    const emptyFiltered = () => {
      const reason = !_embedder
        ? ('no-embedding-model' as const)
        : queryStr.length === 0
          ? ('empty-query' as const)
          : ('no-semantic-matches' as const);
      return {
        success: true,
        results: [],
        searchTime: Date.now() - startTime,
        searchMethod: _embedder ? ('keyword-fallback' as const) : ('keyword' as const),
        reranked: false,
        fallbackReason: reason,
        ...(reason === 'no-embedding-model'
          ? { fallbackDetail: embeddingUnavailableDetail() }
          : {}),
      };
    };

    if (options.docFilter !== undefined) {
      try {
        const [{ hasDocumentFilter }, { matchesLibraryFilter }] = await Promise.all([
          import('../knowledge/document-filter.js'),
          import('../knowledge/library.js'),
        ]);
        if (hasDocumentFilter(options.docFilter)) {
          _filterActive = true;
          const filterNow = Date.now();
          const pathOpts = { rootDir: options.filterRootDir ?? getProjectRoot() };
          const filter = options.docFilter;
          _docPredicate = (m: DocumentMeta) => {
            try {
              return matchesLibraryFilter(m, filter, filterNow, pathOpts);
            } catch {
              return false;
            }
          };
        }
      } catch (e) {
        logBridgeError('bridgeSearchEntries.docFilter', e);
        return emptyFiltered();
      }
    }

    // A search across all namespaces reaches the document chunks too.
    const knowledgeFilterActive = namespace
      ? namespace.startsWith('knowledge:')
      : options.dbPath === undefined || options.dbPath === GLOBAL_BRAIN || !!options.rootDir;
    if (_filterActive && !knowledgeFilterActive) {
      return emptyFiltered();
    }
    if (knowledgeFilterActive) {
      try {
        const dp = await import('../knowledge/document-pipeline.js');
        const rootDir =
          options.dbPath === GLOBAL_BRAIN
            ? getGlobalBrainDir()
            : (options.rootDir ?? getProjectRoot());
        // The namespace's own scope: a version only another scope still uses
        // is superseded here all the same.
        const versions = options.includeSuperseded ? dp.indexedVersionHashes : dp.liveContentHashes;
        _knowledgeLive = versions(rootDir, namespace?.slice('knowledge:'.length), _docPredicate);
        _knowledgeHasMeta = dp.hasKnowledgeMetadata(rootDir);
        _isSupersededKey = dp.isSupersededKey;
      } catch (e) {
        logBridgeError(
          'bridgeSearchEntries.knowledgeFilter',
          e,
        ); /* non-fatal when unfiltered; fail closed when an access filter is active */
        if (_filterActive) return emptyFiltered();
      }
    }
    if (_filterActive && (!_knowledgeHasMeta || !_knowledgeLive || _knowledgeLive.size === 0)) {
      return emptyFiltered();
    }

    // Both methods fetch more than the page, so fusion has candidates to rank.
    const pool = Math.max(limit * 3, 30);
    const activeTier = _embedder?.tier ?? resolveEmbeddingTier();
    const floors = searchFloors(namespace, options.threshold, activeTier);
    // Applied inside the store query: filtering a fetched page afterwards left
    // nothing once old versions outnumbered it. When a document filter is
    // active, `strictDocHashes` also excludes forbidden highlights and non-doc
    // rows during candidate selection so they cannot starve allowed hits.
    const liveDocHashes: { liveDocHashes?: string[]; strictDocHashes?: boolean } =
      _knowledgeLive && _knowledgeHasMeta
        ? {
            liveDocHashes: [..._knowledgeLive],
            ...(_filterActive ? { strictDocHashes: true } : {}),
          }
        : {};

    let vectorHits: VectorHit[] = [];
    // Whole entry texts: a hit's `content` is capped.
    const wholeText = new Map<string, string>();
    // Reported to callers so "(semantic)" can never be printed over keyword hits.
    // The two reasons for skipping the vector path are distinct and must not be
    // conflated: a healthy model given an empty query is not a missing model.
    let fallbackReason:
      | 'no-embedding-model'
      | 'empty-query'
      | 'embedding-failed'
      | 'other-model-vectors'
      | 'no-semantic-matches'
      | undefined = !_embedder
      ? 'no-embedding-model'
      : queryStr.length === 0
        ? 'empty-query'
        : undefined;
    const semanticAttempted = Boolean(_embedder) && queryStr.length > 0;
    let partial = false;
    const deadline = {
      deadline: options.deadlineAt,
      onDeadline: () => {
        partial = true;
      },
    };

    if (_embedder && queryStr.length > 0) {
      try {
        const queryEmbedding = await embedQuery(queryStr);
        if (!queryEmbedding) throw new Error('embedder unavailable');
        const searchResults = await backend.search(queryEmbedding, {
          ...deadline,
          k: pool,
          threshold: floors.semantic,
          filters:
            namespace || liveDocHashes.liveDocHashes
              ? { type: 'exact', namespace, ...liveDocHashes }
              : undefined,
        });
        const { feedbackInfluence } = getAutomemConfig();
        vectorHits = searchResults
          .map((r: any) => {
            const weights = entryWeights(r.entry.metadata);
            // Blend only here (semantic path): r.score is a genuine cosine similarity.
            const blended = blendScore(r.score, weights, feedbackInfluence);
            wholeText.set(r.entry.id, r.entry.content || '');
            return {
              id: r.entry.id,
              key: r.entry.key,
              content: capResultContent(r.entry.content || ''),
              cosine: r.score,
              score: blended,
              namespace: r.entry.namespace,
              provenance: `semantic:${r.score.toFixed(3)}${blended !== r.score ? `→${blended.toFixed(3)}` : ''}`,
              tags: r.entry.tags ?? [],
              _lastUsed: lastUsedAt(r.entry),
            };
          })
          .sort((a: VectorHit, b: VectorHit) => b.score - a.score);
      } catch (e) {
        // fall through to keyword search — but never claim this was semantic
        fallbackReason = 'embedding-failed';
        if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
          console.error(
            '[memory-bridge] semantic search failed — falling back to keyword matching:',
            e,
          );
      }
    }

    // Keyword matching always runs, not just as a fallback: entries stored
    // without embeddings are invisible to the vector path, and word coverage is
    // half of every hit's evidence (#895). Past the deadline, though, what the
    // vectors found is the answer.
    const late = options.deadlineAt !== undefined && Date.now() >= options.deadlineAt;
    if (late) partial = true;
    const keyword = late
      ? null
      : await keywordMatches(backend, queryStr, {
          namespace,
          ...liveDocHashes,
          pool,
          alsoScore: vectorHits.map((h) => h.id),
          ...deadline,
        });
    let hits = fuseHits(vectorHits, keyword, floors, capResultContent, activeTier);

    // The search as a whole is semantic while any hit came from the vector path.
    const fromVectors = hits.some((h) => h.method !== 'keyword');
    const searchMethod: 'semantic' | 'keyword' | 'keyword-fallback' = fromVectors
      ? 'semantic'
      : semanticAttempted
        ? 'keyword-fallback'
        : 'keyword';
    if (!fromVectors && semanticAttempted)
      fallbackReason ??= (await hasOtherModelVectors(
        backend,
        namespace,
        liveDocHashes.liveDocHashes,
      ))
        ? 'other-model-vectors'
        : 'no-semantic-matches';

    // Age hides a result only where its namespace opted into a hard cut (#898).
    const { staleDays, decayHalfLifeDays } = getAutomemConfig();
    hits = dropPastCutoff(hits, staleDays);

    // ── Knowledge superseded filtering (issue #106) ─────────────────
    // Remove document chunks whose content hash is no longer current
    // (i.e. the document was removed via `knowledge_remove` or replaced
    // by a newer ingest). This runs inside the bridge so every caller —
    // embeddings_search, CLI `memory search`, and searchKnowledge — gets
    // the same removal guarantee.
    if (_filterActive && _knowledgeLive) {
      hits = hits.filter((r) => {
        const key = String(r.key ?? '');
        if (!key.startsWith('doc:') && !key.startsWith('highlight:')) return false;
        return _knowledgeLive!.has(key.split(':')[1] ?? '');
      });
    } else if (_knowledgeLive && _isSupersededKey) {
      hits = hits.filter(
        (r) => !_isSupersededKey?.(String(r.key ?? ''), _knowledgeLive!, _knowledgeHasMeta),
      );
    }

    // Document hits cite a document that is still indexed, and each text takes
    // one place in the page (#901).
    if (namespace?.startsWith('knowledge:')) {
      try {
        const { citeLiveSources } = await import('../knowledge/document-sources.js');
        const root =
          options.dbPath === GLOBAL_BRAIN
            ? getGlobalBrainDir()
            : (options.rootDir ?? getProjectRoot());
        hits = citeLiveSources(hits, root, namespace.slice('knowledge:'.length), {
          ...(_docPredicate ? { predicate: _docPredicate } : {}),
          ...(options.includeSuperseded ? { includeSuperseded: true } : {}),
        });
      } catch (e) {
        logBridgeError('bridgeSearchEntries.knowledgeSources', e);
        if (_filterActive) hits = [];
      }
      // A search of old versions asks to see them all.
      if (!options.includeSuperseded) {
        for (const c of keyword?.candidates ?? []) wholeText.set(c.id, c.content);
        hits = distinctBy(hits, (h) => wholeText.get(h.id)?.replace(/\s+/g, ' ').trim());
      }
    }

    // ── Cross-encoder reranking ──────────────────────────────────────
    // Fires only when: reranker loaded, >1 result, not explicitly skipped.
    // Lazy-load on first qualifying search so startup stays fast. It scores
    // the head of the fused ranking, keyword hits included.
    let ranked = hits;
    let reranked = false;
    if (!options.skipRerank && !rerankerDisabled() && hits.length > 1) {
      if (!_reranker && !_rerankerPromise) {
        // First qualifying search — kick off the lazy load. This search
        // proceeds without reranking; the NEXT search will use it.
        loadReranker().catch(() => {
          /* swallowed — retry next time */
        });
      }
      if (_reranker) {
        const head = hits.slice(0, Math.min(limit * 3, Math.max(20, limit)));
        const rr = await rerankResults(queryStr, head, head.length);
        if (rr.applied) ranked = keepRankScale(rr.reranked);
        reranked = rr.applied;
      }
    }

    // Age decay orders last, so the reranker cannot undo it.
    ranked = rankByAge(ranked, decayHalfLifeDays, (r) => r.rankScore);
    const page = pageWithExactKey(ranked, hits, queryStr, limit);
    const results = withOrderScores(page, decayHalfLifeDays, (r) => r.rankScore).map(
      ({ _lastUsed, ...hit }) => hit,
    );

    return {
      success: true,
      results,
      searchTime: Date.now() - startTime,
      searchMethod,
      reranked,
      ...(partial ? { partial } : {}),
      ...(searchMethod === 'semantic' ? {} : { fallbackReason }),
      ...(searchMethod !== 'semantic' && fallbackReason === 'no-embedding-model'
        ? { fallbackDetail: embeddingUnavailableDetail() }
        : {}),
    };
  } catch (e) {
    logBridgeError('bridgeSearchEntries', e);
    noteStoreError(options.dbPath, e);
    return null;
  }
}
