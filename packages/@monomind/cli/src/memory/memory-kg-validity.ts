/**
 * Memory Knowledge Graph — fact validity (#905): the closure ledger that
 * supersession and invalidation write, and the one "current only" filter every
 * read path applies. A closed fact is kept for history, never deleted.
 *
 * Validity is DERIVED from two ledgers on the edge: `closures` (who said it
 * stopped holding) and `claims` (who says it holds). Only an `asserted` claim
 * made after a closure lifts it, so rolling back either side restores the
 * state that came before.
 */

import type { KgClaim } from './memory-kg-claims.js';
import { KG_EDGES_NS } from './memory-kg-model.js';

/** One origin's statement that a fact no longer holds. */
export interface KgClosure {
  origin: string;
  at: number;
  /** Key of the edge that replaced this one; absent for a plain invalidation. */
  by?: string;
}

/** What a read wants to see. Default: current facts only. */
export interface KgFactView {
  includeHistory?: boolean;
  /** Facts that held at this time (ms since epoch). */
  asOf?: number;
}

type Metadata = Record<string, unknown> | undefined;

export function closuresOf(md: Metadata): KgClosure[] {
  const raw = md?.closures;
  return Array.isArray(raw)
    ? (raw as KgClosure[]).filter(
        (c) => c && typeof c.origin === 'string' && typeof c.at === 'number',
      )
    : [];
}

function claimList(md: Metadata): KgClaim[] {
  return Array.isArray(md?.claims) ? (md.claims as KgClaim[]).filter(Boolean) : [];
}

/** Whether `closure` still holds at `time`: nobody asserted the fact again in
 *  between. */
export function closureHolds(closure: KgClosure, claims: KgClaim[], time = Infinity): boolean {
  return !claims.some((c) => c.method === 'asserted' && c.at > closure.at && c.at <= time);
}

/** The shared "current only" filter. */
export function isCurrentFact(md: Metadata): boolean {
  return md?.valid_to == null;
}

/** `isCurrentFact`, widened by what the caller opted into. */
export function factVisible(md: Metadata, view: KgFactView = {}): boolean {
  const { asOf } = view;
  if (asOf === undefined) return view.includeHistory === true || isCurrentFact(md);
  if (typeof md?.valid_from === 'number' && md.valid_from > asOf) return false;
  const claims = claimList(md);
  return !closuresOf(md).some((c) => c.at <= asOf && closureHolds(c, claims, asOf));
}

/** A live asserted claim declared this edge's slot single-valued. Inferred
 *  claims cannot declare one. */
export function declaresSingle(md: Metadata): boolean {
  return claimList(md).some((c) => c.single === true && c.method === 'asserted');
}

/** Explicit contradiction: a claim lost an unresolved slot contest, and nothing
 *  stated (or older than method recording) vouches for the edge without one.
 *  Differently worded descriptions are not a contradiction. */
export function isContested(md: Metadata): boolean {
  const claims = claimList(md);
  return (
    claims.some((c) => c.contests) &&
    !claims.some((c) => !c.contests && (c.method === undefined || c.method === 'asserted'))
  );
}

/** For the generic memory reads (get, list, search, export), which see graph
 *  rows as ordinary entries: true for an edge row that is no longer current. */
export function isClosedFactRow(namespace: string | undefined, md: unknown): boolean {
  return Boolean(namespace?.startsWith(KG_EDGES_NS)) && !isCurrentFact(md as Metadata);
}

/** Drop closed facts from search results, which carry no metadata. */
export async function dropClosedFacts<T extends { key: string; namespace?: string }>(
  rows: T[],
  metadataOf: (row: T) => Promise<unknown>,
): Promise<T[]> {
  const closed = await Promise.all(
    rows.map(
      async (r) =>
        Boolean(r.namespace?.startsWith(KG_EDGES_NS)) &&
        isClosedFactRow(r.namespace, await metadataOf(r)),
    ),
  );
  return rows.filter((_, i) => !closed[i]);
}
