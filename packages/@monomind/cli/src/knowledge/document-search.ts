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
import { hasKnowledgeMetadata, isSupersededKey, readMetadata } from './document-index.js';
import { GLOBAL_BRAIN_SENTINEL, getBridge, globalBrainRoot, namespace } from './document-store.js';
import type { KnowledgeExcerpt } from './document-types.js';
import { profileStoreDir } from './profile-store.js';
import { combineSearchMethods, type SearchMethodReport } from './search-method.js';

// Head-of-chunk cap for text served by searchKnowledge — chunks are
// heading-anchored, so the head carries the most relevant content.
const SEARCH_EXCERPT_TEXT_CAP = 800;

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
  const reports: SearchMethodReport[] = [];

  const perTarget = await Promise.all(
    targets.map(async (t) => {
      const meta = readMetadata(t.root);
      const hasMeta = hasKnowledgeMetadata(t.root);
      const live = new Set<string>();
      for (const m of meta) if (m.contentHash) live.add(m.contentHash);
      // Reading by key goes through the same filtering and citing below.
      const reader = keys ? { bridgeSearchEntries: () => chunkRows(bridge, t, keys) } : bridge;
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
        })
        .catch(() => null);
      if (result?.success) reports.push(result);
      if (!result?.success || !result.results.length) return [];
      const hashToFile = new Map<string, string>();
      const hashToProvenance = new Map<string, CaptureProvenance>();
      for (const m of meta) {
        hashToFile.set(m.contentHash, m.filePath);
        if (m.provenance) hashToProvenance.set(m.contentHash, m.provenance);
      }
      const kept = includeSuperseded
        ? result.results
        : result.results.filter((r: any) => !isSupersededKey(String(r.key ?? ''), live, hasMeta));
      return kept.slice(0, limit).map((r) => {
        const parts = r.key.startsWith('doc:') ? r.key.split(':') : [];
        const hash = parts[1] ?? '';
        const idx = parseInt(parts[2] ?? '0', 10);
        // The src: tag stored at ingest is the chunk's OWN provenance — the
        // hash→file map can misattribute when two documents share identical
        // content, and goes empty when a re-ingested file's hash changed.
        const srcTag = (r.tags ?? []).find((tag: string) => tag.startsWith('src:'));
        const filePath = srcTag ? srcTag.slice(4) : (hashToFile.get(hash) ?? '');
        // Identical files share a row: the provenance is the cited file's.
        const cited = meta.find((m) => m.contentHash === hash && m.filePath === filePath);
        const provenance = cited ? cited.provenance : hashToProvenance.get(hash);
        const superseded = includeSuperseded && isSupersededKey(String(r.key ?? ''), live, hasMeta);
        // RCL-10: offsets ride on the chunk's own `span:` tag, so citing a hit
        // costs nothing here. Chunks stored before span tags simply have none,
        // and `doc cite --chunk` recomputes them from the document.
        const span = parseSpanTag(r.tags as string[] | undefined);
        const excerpt: KnowledgeExcerpt = {
          id: r.id,
          filePath,
          // Serve the head of the chunk only — chunks are heading-anchored, so the
          // head carries the most relevant text, and full chunks (up to ~3.2K
          // chars) bloat every search response.
          text:
            typeof r.content === 'string' && r.content.length > SEARCH_EXCERPT_TEXT_CAP
              ? r.content.slice(0, SEARCH_EXCERPT_TEXT_CAP)
              : r.content,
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
