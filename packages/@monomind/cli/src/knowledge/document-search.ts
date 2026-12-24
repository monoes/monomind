/**
 * Knowledge search — the read side of the pipeline.
 *
 * Fans a query out across the requested stores (project, global, or both),
 * merges their rankings, drops chunks belonging to superseded document
 * versions, and decorates each surviving hit with what a caller needs to cite it: the source path, capture
 * provenance, and the chunk's character span.
 *
 * Split out of document-pipeline.ts.
 *
 * @module v1/cli/knowledge/document-search
 */

// Static import is safe and deliberate: memory-bridge imports only node builtins
// at module scope (everything heavy is lazy), and the project-root rule must not
// be duplicated — two copies of "which directory is this project" is exactly the
// bug this default exists to fix.
import { getProjectRoot } from '../memory/memory-bridge.js';
import { chunkKey, distinctBy } from '../memory/text-tokens.js';
import type { CaptureProvenance } from './capture-envelope.js';
import { chunkRows } from './chunk-rows.js';
import { citationAnchor, parseSpanTag } from './citation.js';
import { hasDocumentFilter } from './document-filter.js';
import { hasKnowledgeMetadata, isSupersededKey, readMetadata } from './document-index.js';
import { GLOBAL_BRAIN_SENTINEL, getBridge, globalBrainRoot, namespace } from './document-store.js';
import type { DocumentMeta, KnowledgeExcerpt } from './document-types.js';
import { indexedRecords } from './document-versions.js';
import { excerptForHit, SEARCH_EXCERPT_CHARS } from './excerpt.js';
import { type LibraryFilter, matchesLibraryFilter } from './library.js';
import { profileStoreDir } from './profile-store.js';
import { combineSearchMethods, type SearchMethodReport } from './search-method.js';

/** Small additive boost so project knowledge wins ties against the global
 *  brain — local context is more likely to be what the user means. Applied to
 *  the reported similarity and to the rank score that merges the stores. */
const PROJECT_SCOPE_BOOST = 0.05;

export async function searchKnowledge(
  query: string,
  opts?: {
    scope?: string;
    limit?: number;
    /** Minimum score for both methods: cosine for a vector hit, share of the
     *  query's words for a keyword hit. Omit for the per-method defaults, which
     *  also require a chunk sharing no query word to be clearly similar. */
    minScore?: number;
    rootDir?: string;
    /** which store(s): project-only, global-only, or both (default). */
    store?: 'project' | 'global' | 'all';
    /** Return chunks from superseded document versions too, flagged
     *  `superseded: true`. Default false — see the note above `liveContentHashes`. */
    includeSuperseded?: boolean;
    /** Skip cross-encoder reranking. Default false. */
    skipRerank?: boolean;
    /** Told once how the search actually ran across the searched stores. */
    onMethod?: (report: SearchMethodReport) => void;
    /** Read these chunks, live versions only, instead of searching; each
     *  excerpt then names its `key` (#907). */
    keys?: string[];
    /** Query-time document metadata filter (fail-closed allow-list). */
    filter?: LibraryFilter;
  },
): Promise<KnowledgeExcerpt[]> {
  const bridge = await getBridge();
  if (!bridge) return [];

  const scope = opts?.scope ?? 'shared';
  const keys = opts?.keys;
  const limit = keys?.length ?? opts?.limit ?? 10;
  const store = opts?.store ?? 'all';

  const targets: Array<{
    ns: string;
    dbPath?: string;
    root: string;
    label: string;
    boost: number;
  }> = [];
  if (store !== 'global') {
    // A `profile:<id>` scope names its own store outright; anything else is
    // the project store it has always been.
    const profileDir = profileStoreDir(scope);
    targets.push({
      ns: namespace(scope),
      ...(profileDir ? { dbPath: profileDir } : {}),
      root: profileDir ?? opts?.rootDir ?? getProjectRoot(),
      label: scope,
      boost: PROJECT_SCOPE_BOOST,
    });
  }
  if (store !== 'project') {
    targets.push({
      ns: namespace('global'),
      dbPath: GLOBAL_BRAIN_SENTINEL,
      root: globalBrainRoot(),
      label: 'global',
      boost: 0,
    });
  }

  const includeSuperseded = opts?.includeSuperseded === true && !keys;
  const filter = opts?.filter;
  const filterActive = hasDocumentFilter(filter);
  const projectRoot = opts?.rootDir ?? getProjectRoot();
  const filterNow = Date.now();
  const predicate = filterActive
    ? (m: DocumentMeta) => {
        try {
          return matchesLibraryFilter(m, filter!, filterNow, { rootDir: projectRoot });
        } catch {
          return false;
        }
      }
    : undefined;
  const reports: SearchMethodReport[] = [];

  const perTarget = await Promise.all(
    targets.map(async (t) => {
      const targetScope = t.ns.slice('knowledge:'.length);
      const rawMeta = readMetadata(t.root);
      const meta = predicate
        ? rawMeta.filter((m) => m.scope === targetScope && predicate(m))
        : rawMeta;
      const historyMeta = includeSuperseded
        ? indexedRecords(t.root).filter(
            (m) => m.scope === targetScope && (!predicate || predicate(m)),
          )
        : [];
      const hasMeta = hasKnowledgeMetadata(t.root);
      const live = new Set<string>();
      for (const m of meta) if (m.contentHash) live.add(m.contentHash);
      const allowedHashes = new Set<string>(live);
      for (const m of historyMeta) if (m.contentHash) allowedHashes.add(m.contentHash);
      // Reading by key goes through the same filtering and citing below.
      const reader = keys
        ? { bridgeSearchEntries: () => chunkRows(bridge, t, keys, predicate) }
        : bridge;
      const result = await reader
        .bridgeSearchEntries({
          query,
          namespace: t.ns,
          limit,
          threshold: opts?.minScore,
          dbPath: t.dbPath,
          skipRerank: opts?.skipRerank,
          includeSuperseded,
          rootDir: t.root,
          ...(filterActive ? { docFilter: filter, filterRootDir: projectRoot } : {}),
        })
        .catch(() => null);
      if (result?.success) reports.push(result);
      if (!result?.success || !result.results.length) return [];
      const hashToFile = new Map<string, string>();
      const hashToProvenance = new Map<string, CaptureProvenance>();
      for (const m of [...historyMeta, ...meta]) {
        hashToFile.set(m.contentHash, m.filePath);
        if (m.provenance) hashToProvenance.set(m.contentHash, m.provenance);
      }
      const kept = filterActive
        ? result.results.filter((r: any) => {
            const key = String(r.key ?? '');
            if (!key.startsWith('doc:') && !key.startsWith('highlight:')) return false;
            return allowedHashes.has(key.split(':')[1] ?? '');
          })
        : includeSuperseded
          ? result.results
          : result.results.filter((r: any) => !isSupersededKey(String(r.key ?? ''), live, hasMeta));
      // One stored-entry read per hit: the excerpt is cut around the query
      // from the whole chunk.
      const excerpts = kept.slice(0, limit).map(async (r) => {
        const { text, tags } = await excerptForHit(bridge, query, r, {
          namespace: t.ns,
          dbPath: t.dbPath,
          maxChars: SEARCH_EXCERPT_CHARS,
          sectionCounts: true,
        });
        const parts =
          r.key.startsWith('doc:') || r.key.startsWith('highlight:') ? r.key.split(':') : [];
        const hash = parts[1] ?? '';
        const idx = parseInt(parts[2] ?? '0', 10);
        // The hit's src: tag (or parent:<scope>: tag on a highlight) names the
        // chunk's OWN source — the hash→file map can misattribute when two
        // documents share identical content, and goes empty when a re-ingested
        // file's hash changed.
        const parentPrefix = `parent:${targetScope}:`;
        const srcTag = tags.find((tag) => tag.startsWith('src:'));
        const parentTag = tags.find((tag) => tag.startsWith(parentPrefix));
        const filePath = srcTag
          ? srcTag.slice(4)
          : parentTag
            ? parentTag.slice(parentPrefix.length)
            : (hashToFile.get(hash) ?? '');
        // Identical files share a row: the provenance is the cited file's.
        const cited =
          meta.find((m) => m.contentHash === hash && m.filePath === filePath) ??
          (includeSuperseded
            ? historyMeta.find((m) => m.contentHash === hash && m.filePath === filePath)
            : undefined);
        // Defense-in-depth fail closed: when a filter is active, never return a
        // hit without a matching allowed metadata record.
        if (filterActive && !cited) return null;
        const provenance = cited
          ? cited.provenance
          : filterActive
            ? undefined
            : hashToProvenance.get(hash);
        const superseded =
          includeSuperseded && isSupersededKey(String(r.key ?? ''), live, hasMeta || filterActive);
        // RCL-10: offsets ride on the chunk's own `span:` tag, so citing a hit
        // costs nothing here. Chunks stored before span tags simply have none,
        // and `doc cite --chunk` recomputes them from the document.
        const span = parseSpanTag(tags);
        const excerpt: KnowledgeExcerpt = {
          id: r.id,
          filePath,
          // An excerpt, not the chunk: full chunks (up to ~3.2K chars) bloat
          // every search response.
          text,
          similarity: r.score + t.boost,
          method: r.method,
          chunkIndex: Number.isNaN(idx) ? 0 : idx,
          scope: t.label,
          ...(keys ? { key: r.key } : {}),
          ...(superseded ? { superseded: true } : {}),
          // RCL-07: only LIVE versions carry provenance here — a superseded
          // chunk's record is no longer in the live metadata. Its `url:` tag
          // still identifies the page it came from.
          ...(provenance ? { provenance } : {}),
          ...(span
            ? {
                startChar: span.startChar,
                endChar: span.endChar,
                anchor: citationAnchor(hash, span.startChar, span.endChar),
              }
            : {}),
        };
        return { excerpt, rankScore: r.rankScore + t.boost, key: r.key };
      });
      return (await Promise.all(excerpts)).filter(
        (item): item is NonNullable<typeof item> => item !== null,
      );
    }),
  );

  opts?.onMethod?.(combineSearchMethods(reports));
  // Merged by rank score: the two methods' scores are not comparable.
  const merged = perTarget.flat().sort((a, b) => b.rankScore - a.rankScore);
  // Both stores can hold one chunk; a search of old versions asks to see all.
  return (includeSuperseded ? merged : distinctBy(merged, (hit) => chunkKey(hit.key)))
    .slice(0, limit)
    .map((hit) => hit.excerpt);
}
