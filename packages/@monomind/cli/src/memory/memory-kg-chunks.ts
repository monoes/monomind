/**
 * Memory Knowledge Graph — source chunks (#907): the document chunks an
 * asserted claim was read from, so a search can point a fact back at its text.
 *
 * A chunk is named by its key (`doc:<content hash>:<n>`), which dies with the
 * document version it belongs to. Only asserted claims keep sources, and only
 * a fact that holds, undisputed, hands them to a search.
 */

import { getBackend } from './memory-bridge-backend.js';
import { GLOBAL_BRAIN } from './memory-bridge-paths.js';
import type { KgClaim } from './memory-kg-claims.js';
import { type KgEdgeInput, MAX_CHUNKS_PER_CLAIM } from './memory-kg-model.js';
import { isContested, isCurrentFact } from './memory-kg-validity.js';

const CHUNK_KEY_RE = /^doc:[0-9a-f]{64}:\d+$/;

/** The chunk key each reference names: a key as it is, or the id of a document
 *  search result in the project or global store. What names neither is absent. */
export async function resolveChunkRefs(refs: Iterable<string>): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const ref of new Set(refs)) {
    if (CHUNK_KEY_RE.test(ref)) {
      found.set(ref, ref);
      continue;
    }
    for (const dbPath of [undefined, GLOBAL_BRAIN]) {
      const backend = await getBackend(dbPath);
      const entry = await backend?.get(ref);
      if (entry?.namespace?.startsWith('knowledge:') && CHUNK_KEY_RE.test(entry.key)) {
        found.set(ref, entry.key);
        break;
      }
    }
  }
  return found;
}

/** The chunk keys one ingest cites, per edge and per endpoint name (`memo`
 *  is the caller's endpoint identity), and the references that name nothing. */
export async function citedChunks(
  edges: KgEdgeInput[],
  memo: (name: string, type: string) => string,
): Promise<{
  edge: Map<KgEdgeInput, string[]>;
  endpoint: Map<string, string[]>;
  unresolved: string[];
}> {
  const refs = new Set(edges.flatMap((e) => (Array.isArray(e.chunkIds) ? e.chunkIds : [])));
  const keys = await resolveChunkRefs(refs);
  const edge = new Map<KgEdgeInput, string[]>();
  const endpoint = new Map<string, string[]>();
  for (const e of edges) {
    const cited = (e.chunkIds ?? []).flatMap((ref) => keys.get(ref) ?? []);
    if (!cited.length) continue;
    edge.set(e, cited);
    for (const id of [
      memo(e.source, e.sourceType ?? 'entity'),
      memo(e.target, e.targetType ?? 'entity'),
    ])
      endpoint.set(id, [...(endpoint.get(id) ?? []), ...cited]);
  }
  return { edge, endpoint, unresolved: [...refs].filter((ref) => !keys.has(ref)) };
}

/** The sources of a fact, newest assertion first. Nothing inferred, disputed or
 *  closed points anywhere. */
export function factChunkIds(md: Record<string, unknown>): string[] {
  if (md.method !== 'asserted' || !isCurrentFact(md) || isContested(md)) return [];
  const claims = (Array.isArray(md.claims) ? (md.claims as KgClaim[]) : [])
    .filter((c) => c?.method === 'asserted' && !c.contests && Array.isArray(c.chunks))
    .sort((a, b) => b.at - a.at);
  return [...new Set(claims.flatMap((c) => c.chunks ?? []))].slice(0, MAX_CHUNKS_PER_CLAIM);
}
