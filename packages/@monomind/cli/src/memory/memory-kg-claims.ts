/**
 * Memory Knowledge Graph — the claims ledger: per-origin support from which
 * an element's description, extraction method, validity and conflict flag are
 * derived, and origin withdrawal. Split out of memory-kg.ts, which
 * re-exports the public symbols.
 */

import { MAX_CHUNKS_PER_CLAIM, MAX_CLAIMS } from './memory-kg-model.js';
import type { KgClosure } from './memory-kg-validity.js';
import { closureHolds, closuresOf, isContested } from './memory-kg-validity.js';

// ── Claims (per-origin support, from which summaries are derived) ────

/** How a claim came to exist.
 *
 *  `asserted` — someone stated it: an LLM distillation, an explicit
 *  `memory_kg_ingest`, an org's `org_learn`.
 *  `heuristic` — `heuristicExtract` inferred it from two names appearing in one
 *  sentence. Nobody asserted it, and the module header has always called it
 *  lower-trust; until now nothing downstream could tell the two apart.
 *  `consolidated` — the consolidation worker concatenated facts the graph
 *  already holds. Nobody stated the resulting text either. */
export type KgExtractionMethod = 'asserted' | 'heuristic' | 'consolidated';

const METHODS: readonly unknown[] = ['asserted', 'heuristic', 'consolidated'];

/** One origin's assertion about an element. An origin re-asserting replaces its
 *  own contribution — a run stands behind its latest word, not its first. */
export interface KgClaim {
  origin: string;
  description: string;
  /** Assertion time, and the ordering that decides which claim is current. */
  at: number;
  /** Absent on rows written before extraction method was recorded. Absent means
   *  UNKNOWN, never `asserted` — defaulting an unrecorded method to the higher
   *  trust would relabel every old co-occurrence guess as a stated fact. */
  method?: KgExtractionMethod;
  /** This (asserted) claim declared the edge's relation single-valued. */
  single?: boolean;
  /** This claim lost an unresolved single-valued slot contest (#905). */
  contests?: boolean;
  /** Keys of the document chunks an asserted claim was read from (#907). */
  chunks?: string[];
  /** Role or writer that asserted this claim, when recorded. */
  author?: string;
}

/** The stored fields derived from a claim ledger. `description` is DERIVED, so
 *  no caller can set it directly and no merge rule has to guess which of two
 *  strings is truer. */
export interface DerivedClaims {
  claims: KgClaim[];
  description: string;
  /** Role or writer of the current claim, when recorded. */
  author?: string;
  origin_refs: string[];
  provenance_complete: boolean;
  origins_dropped: number;
  /** An explicit, unresolved contradiction (see `isContested`). Two origins
   *  wording the same fact differently is not one. */
  conflict: boolean;
  /** The element's standing, projected from its claims. Absent when any live
   *  claim predates method recording — "not recorded", which is not the same
   *  answer as `asserted`. */
  method?: KgExtractionMethod;
  /** Who said the fact stopped holding. Edges only. */
  closures?: KgClosure[];
  /** When the fact stopped holding; null while it holds. */
  valid_to: number | null;
  /** Key of the edge that replaced it, when one did. */
  superseded_by?: string;
}

let lastClaimTime = 0;

/** Now, strictly later than the previous call: "which assertion is newer"
 *  decides what closes what, so two ingests in one millisecond must differ. */
export function claimTime(): number {
  lastClaimTime = Math.max(Date.now(), lastClaimTime + 1);
  return lastClaimTime;
}

function claimsOf(md: Record<string, unknown>): KgClaim[] {
  const raw = md.claims;
  if (Array.isArray(raw))
    return (raw as KgClaim[])
      .filter((c) => c && typeof c.origin === 'string')
      .map((c) => ({
        origin: c.origin,
        description: typeof c.description === 'string' ? c.description : '',
        at: typeof c.at === 'number' ? c.at : 0,
        ...(METHODS.includes(c.method) ? { method: c.method } : {}),
        ...(c.single === true ? { single: true } : {}),
        ...(c.contests === true ? { contests: true } : {}),
        ...(Array.isArray(c.chunks) && c.chunks.length ? { chunks: c.chunks } : {}),
        ...(typeof c.author === 'string' && c.author.trim() ? { author: c.author.trim() } : {}),
      }));
  // Pre-ledger row (including every entry written before KG_ID_VERSION 2):
  // seed one contribution per recorded origin, all carrying the one description
  // the merge left behind. That is the honest reconstruction — the old merge
  // destroyed which origin said what — and it preserves current rollback
  // behaviour exactly: withdrawing one of several origins leaves the summary
  // unchanged, withdrawing the last deletes the element.
  const origins = Array.isArray(md.origin_refs) ? (md.origin_refs as string[]) : [];
  const description = typeof md.description === 'string' ? md.description : '';
  const at = typeof md.valid_from === 'number' ? md.valid_from : 0;
  const rawAuthor =
    typeof md.author === 'string' ? md.author : typeof md.by === 'string' ? md.by : '';
  const author = rawAuthor.trim();
  return origins.map((origin) => ({ origin, description, at, ...(author ? { author } : {}) }));
}

/** `origin`'s own contribution to an element, if it makes one. */
export function claimFor(md: Record<string, unknown>, origin: string): KgClaim | undefined {
  return claimsOf(md).find((c) => c.origin === origin);
}

/** When an element was last stated by an `asserted` claim; 0 if never. */
export function lastAssertedAt(md: Record<string, unknown>): number {
  return Math.max(0, ...claimsOf(md).map((c) => (c.method === 'asserted' ? c.at : 0)));
}

/** `earlier` and `cited` as one source list, the newest kept past the cap. */
function joinSources(earlier: string[] = [], cited: string[] = []): string[] {
  return [...new Set([...earlier, ...cited])].slice(-MAX_CHUNKS_PER_CLAIM);
}

function droppedOf(md: Record<string, unknown>): number {
  return typeof md.origins_dropped === 'number' ? md.origins_dropped : 0;
}

/** Add or replace `origin`'s contribution and re-derive everything that hangs
 *  off the ledger. */
export function applyClaim(
  md: Record<string, unknown>,
  origin: string,
  description: string,
  now: number,
  method: KgExtractionMethod = 'asserted',
  single = false,
  /** Document chunk keys this assertion was read from; kept when asserted. */
  chunks: string[] = [],
  /** Role or writer asserting this claim, when known. */
  author?: string,
): DerivedClaims {
  const existing = claimsOf(md);
  const closures = closuresOf(md);
  const unchanged = () => deriveClaims(existing, closures, droppedOf(md));
  const prior = existing.find((c) => c.origin === origin);
  const asserted = method === 'asserted';
  const cited = asserted ? chunks : [];
  const cleanAuthor = typeof author === 'string' && author.trim() ? author.trim() : undefined;

  // What an origin STATED is never replaced by what was inferred under the
  // same ref.
  if (!asserted && prior?.method === 'asserted') return unchanged();

  // An EMPTY description is support without content — "this entity exists",
  // which is what naming an edge endpoint asserts. It must never overwrite what
  // the same origin already said, or an edge listing a node the same payload
  // described would blank that description out. Stating a closed or newly
  // single-valued fact again still counts.
  const keepWords = !description.trim() && Boolean(prior?.description.trim());
  if (keepWords && !(asserted && (closures.length || single))) {
    if (!prior || !cited.length) return unchanged();
    // A source alone joins the claim without renewing it.
    const sourced = existing.map((c) =>
      c === prior ? { ...c, chunks: joinSources(c.chunks, cited) } : c,
    );
    return deriveClaims(sourced, closures, droppedOf(md));
  }

  const words = keepWords && prior ? prior.description : description;
  const claimAuthor = keepWords && prior ? prior.author : cleanAuthor;
  // A source supports the words it was cited for.
  const sources = joinSources(words === prior?.description ? prior?.chunks : [], cited);
  const claims = existing.filter((c) => c.origin !== origin);
  claims.push({
    origin,
    description: words,
    // Strictly after any closure it lifts.
    at: asserted ? Math.max(now, ...closures.map((c) => c.at + 1)) : now,
    method,
    ...(asserted && (single || prior?.single) ? { single: true } : {}),
    ...(asserted && sources.length ? { chunks: sources } : {}),
    ...(claimAuthor ? { author: claimAuthor } : {}),
  });
  return deriveClaims(claims, closures, droppedOf(md));
}

/** Record that `origin` closed this fact, `by` naming the replacement. */
export function applyClosure(
  md: Record<string, unknown>,
  origin: string,
  now: number,
  by?: string,
): DerivedClaims {
  const claims = claimsOf(md);
  const closures = closuresOf(md);
  const held = closures.some((c) => c.origin === origin && c.by === by && closureHolds(c, claims));
  if (!held)
    closures.push({ origin, at: Math.max(now, lastAssertedAt(md)), ...(by ? { by } : {}) });
  return deriveClaims(claims, closures, droppedOf(md));
}

/** Mark `origin`'s claim as one side of an unresolved contradiction. */
export function applyContest(md: Record<string, unknown>, origin: string): DerivedClaims {
  const claims = claimsOf(md).map((c) => (c.origin === origin ? { ...c, contests: true } : c));
  return deriveClaims(claims, closuresOf(md), droppedOf(md));
}

/** The element's standing, from its surviving claims.
 *
 *  One asserted claim outranks any number of co-occurrence guesses: a fact
 *  someone stated does not become less stated because a heuristic also stumbled
 *  onto it. A claim with no recorded method makes the whole projection UNKNOWN
 *  rather than voting — an old row cannot be read as evidence either way.
 *  Consolidated text only counts when it is all there is. */
function deriveMethod(claims: KgClaim[]): KgExtractionMethod | undefined {
  const judged = claims.filter((c) => c.method !== 'consolidated');
  if (!judged.length) return claims.length ? 'consolidated' : undefined;
  if (judged.some((c) => !c.method)) return undefined;
  return judged.some((c) => c.method === 'asserted') ? 'asserted' : 'heuristic';
}

function deriveClaims(
  claims: KgClaim[],
  closures: KgClosure[],
  alreadyDropped: number,
): DerivedClaims {
  let dropped = alreadyDropped;
  if (claims.length > MAX_CLAIMS) {
    // Oldest support goes first, and the loss is RECORDED. The scheme this
    // replaced did the same drop silently and left the entry claiming a
    // complete history it no longer had.
    dropped += claims.length - MAX_CLAIMS;
    claims = claims.slice(-MAX_CLAIMS);
  }
  const log = closures.slice(-MAX_CLAIMS);
  const holding = log.filter((c) => closureHolds(c, claims)).sort((a, b) => a.at - b.at);
  const current = currentClaim(claims);
  return {
    claims,
    description: current?.description ?? '',
    author: current?.author,
    // A closing origin is listed so that rolling it back finds its closure.
    origin_refs: [...new Set([...claims, ...log].map((c) => c.origin))],
    provenance_complete: dropped === 0,
    origins_dropped: dropped,
    conflict: isContested({ claims }),
    method: deriveMethod(claims),
    closures: log.length ? log : undefined,
    valid_to: holding.length ? holding[0].at : null,
    // What replaced it when it stopped holding: a closure made later (a newer
    // value closes every older one again, for rollback) did not replace it.
    superseded_by: holding.find((c) => c.by && c.at === holding[0].at)?.by,
  };
}

/** The current claim: the most recent contribution that actually says
 *  something (or, when none carries a description, the most recent claim).
 *  LATEST wins, not longest — length measures verbosity, and "longest wins" is
 *  why re-ingesting a corrected "Now PostgreSQL" left the stale MySQL blurb in
 *  place. Inferred text (heuristic or consolidated) never displaces a stated or
 *  unrecorded one, however recent. */
function currentClaim(claims: KgClaim[]): KgClaim | undefined {
  const said = claims.filter((c) => c.description.trim());
  const pool = said.length ? said : claims;
  const stated = pool.filter((c) => c.method === undefined || c.method === 'asserted');
  let best: KgClaim | undefined;
  for (const c of stated.length ? stated : pool) {
    if (!best || c.at >= best.at) best = c;
  }
  return best;
}

/** Withdraw every `heuristic` claim, whoever made it (#906 cleanup). Returns
 *  null when nothing else asserts the element; the caller's own object when it
 *  holds no heuristic claim at all. */
export function withoutHeuristicClaims<T extends Record<string, unknown>>(
  md: T,
): DerivedClaims | T | null {
  const claims = claimsOf(md);
  const remaining = claims.filter((c) => c.method !== 'heuristic');
  if (remaining.length === claims.length) return md;
  return remaining.length ? deriveClaims(remaining, closuresOf(md), droppedOf(md)) : null;
}

/** Put withdrawn `heuristic` claims back, as they were. Only that method: what
 *  a restore adds can never raise an element's standing. An origin that has
 *  spoken again since keeps its newer claim. */
export function restoreHeuristicClaims(
  md: Record<string, unknown>,
  withdrawn: Record<string, unknown>,
): DerivedClaims {
  const claims = claimsOf(md);
  const present = new Set(claims.map((c) => c.origin));
  const back = claimsOf(withdrawn).filter(
    (c) => c.method === 'heuristic' && !present.has(c.origin),
  );
  return deriveClaims([...claims, ...back], closuresOf(md), droppedOf(md));
}

/** Withdraw one origin: its claim and any closure it made. Returns null when
 *  nothing asserts the element any more (the caller deletes it); otherwise the
 *  RE-DERIVED state, which is what restores a previous correct description, or
 *  reopens a superseded fact, after a bad update is rolled back. */
export function withoutOrigin(md: Record<string, unknown>, origin: string): DerivedClaims | null {
  const remaining = claimsOf(md).filter((c) => c.origin !== origin);
  if (!remaining.length) return null;
  const closures = closuresOf(md).filter((c) => c.origin !== origin);
  return deriveClaims(remaining, closures, droppedOf(md));
}
