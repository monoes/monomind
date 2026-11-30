/**
 * Memory Knowledge Graph — what `doctor` reports about a graph (how recently it
 * was fed, how much of it is guesswork) and removal of the contentless entries
 * `hooks_post-task` used to write (#903).
 */

import { kgNamespaces } from './memory-kg-model.js';
import { kgRollback } from './memory-kg-rollback.js';
import { originsOf, scanNamespace } from './memory-kg-scan.js';

/** The retired writer's refs: one per task, or the bare string older releases
 *  used. Nothing else mints them. */
export function isPostTaskOrigin(originRef: string): boolean {
  return originRef === 'hooks-post-task' || originRef.startsWith('hooks-post-task:');
}

export interface KgHealth {
  /** Entities, not counting those only the retired post-task writer supports. */
  nodes: number;
  /** Of `nodes`, how many are inferred rather than stated. */
  heuristicNodes: number;
  /** Newest dated claim from any other writer; null when there is none. */
  lastIngestAt: number | null;
  /** Elements only the retired writer supports, i.e. what removal deletes. */
  postTaskEntries: number;
  postTaskOrigins: string[];
  /** False when a namespace could not be read, so the numbers are partial. */
  covered: boolean;
}

export async function kgHealth(dbPath?: string): Promise<KgHealth> {
  const ns = kgNamespaces();
  const origins = new Set<string>();
  const health = { nodes: 0, heuristicNodes: 0, postTaskEntries: 0, covered: true };
  let lastIngestAt: number | null = null;
  for (const namespace of [ns.nodes, ns.edges, ns.rules]) {
    const covered = await scanNamespace(namespace, dbPath, (page) => {
      for (const entry of page) {
        const md = (entry.metadata ?? {}) as Record<string, unknown>;
        const refs = originsOf(entry);
        const junk = refs.filter(isPostTaskOrigin);
        for (const ref of junk) origins.add(ref);
        if (refs.length && junk.length === refs.length) {
          health.postTaskEntries++;
          continue;
        }
        if (namespace === ns.nodes) {
          health.nodes++;
          if (md.method === 'heuristic') health.heuristicNodes++;
        }
        // Rows older than the claim ledger carry only `valid_from`.
        const claims = Array.isArray(md.claims)
          ? (md.claims as { origin?: string; at?: number }[])
          : [{ at: md.valid_from as number | undefined }];
        for (const claim of claims) {
          if (typeof claim.at !== 'number' || isPostTaskOrigin(claim.origin ?? '')) continue;
          if (lastIngestAt === null || claim.at > lastIngestAt) lastIngestAt = claim.at;
        }
      }
    });
    if (!covered) health.covered = false;
  }
  return { ...health, lastIngestAt, postTaskOrigins: [...origins] };
}

/** Withdraw the retired writer's support, and only it: an element another origin
 *  also asserted survives.
 *
 *  // monolean: one rollback (a namespace scan) per task ref, which is fine for
 *  // a one-off cleanup; batch the refs into one pass if it ever proves slow. */
export async function kgRemovePostTaskEntries(
  dbPath?: string,
): Promise<{ success: boolean; origins: number; deleted: number; error?: string }> {
  const { postTaskOrigins, covered } = await kgHealth(dbPath);
  let success = covered;
  let deleted = 0;
  let error = covered ? undefined : 'memory backend unavailable';
  for (const originRef of postTaskOrigins) {
    const res = await kgRollback({ originRef, dbPath });
    deleted += res.deleted + (res.danglingEdgesRemoved ?? 0);
    if (!res.success) {
      success = false;
      error = res.error;
    }
  }
  return { success, origins: postTaskOrigins.length, deleted, ...(error ? { error } : {}) };
}
