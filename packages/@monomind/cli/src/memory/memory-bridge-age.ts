/**
 * Memory Bridge — the age policy (#898). Age orders search results; it hides
 * them only in a namespace listed under `scaffold.staleDays` in
 * automem-config.json. Both search paths and consolidation measure age from the
 * last update or use.
 */

const DAY_MS = 86_400_000;
/** The most age can cost: however old, an entry ranks at 80% of its score or more. */
const AGE_DECAY_FLOOR = 0.8;

/** When an entry was last updated or used; 0 when unknown. */
export function lastUsedAt(entry: {
  createdAt?: number;
  updatedAt?: number;
  lastAccessedAt?: number;
}): number {
  return Math.max(entry.updatedAt || 0, entry.lastAccessedAt || 0) || entry.createdAt || 0;
}

/** Documents, org and agent memory, the knowledge graph and rules are durable
 *  state: their age says nothing about their relevance. */
function isDurableNamespace(ns: string): boolean {
  return (
    ns.startsWith('knowledge:') ||
    ns.startsWith('org:') ||
    ns.startsWith('agent:') ||
    ns.startsWith('kg:') ||
    ns === 'rules'
  );
}

interface AgedResult {
  score: number;
  namespace?: string;
  /** `lastUsedAt` of the underlying entry. */
  _lastUsed?: number;
}

/** Apply the opt-in hard cut: namespace → maximum days since last update or use. */
export function dropPastCutoff<T extends AgedResult>(
  results: T[],
  staleDays: ReadonlyMap<string, number>,
): T[] {
  const now = Date.now();
  return results.filter((r) => {
    const days = staleDays.get(String(r.namespace ?? ''));
    return days === undefined || !r._lastUsed || r._lastUsed > now - days * DAY_MS;
  });
}

/** `r`'s `value` (default: its score) discounted for age: what orders it. */
function ageDiscounted<T extends AgedResult>(
  r: T,
  halfLifeDays: number,
  value: (r: T) => number,
  now: number,
): number {
  if (halfLifeDays <= 0 || !r._lastUsed || isDurableNamespace(String(r.namespace ?? '')))
    return value(r);
  const ageDays = Math.max(0, now - r._lastUsed) / DAY_MS;
  const freshness = 0.5 ** (ageDays / halfLifeDays);
  return value(r) * (AGE_DECAY_FLOOR + (1 - AGE_DECAY_FLOOR) * freshness);
}

/** Order results by `value` (their score) discounted for age. Reported scores
 *  are not changed, so a caller's score threshold never turns the decay into a
 *  filter. */
export function rankByAge<T extends AgedResult>(
  results: T[],
  halfLifeDays: number,
  value: (r: T) => number = (r) => r.score,
): T[] {
  if (halfLifeDays <= 0) return results;
  const now = Date.now();
  const rank = (r: T): number => ageDiscounted(r, halfLifeDays, value, now);
  return [...results].sort((a, b) => rank(b) - rank(a));
}

/** Give every result of an ordered page the value that ordered it, for display.
 *  A result placed after a lower one (the exact-key slot) is shown no higher. */
export function withOrderScores<T extends AgedResult>(
  page: T[],
  halfLifeDays: number,
  value: (r: T) => number,
): (T & { orderScore: number })[] {
  const now = Date.now();
  let ceiling = Number.POSITIVE_INFINITY;
  return page.map((r) => {
    ceiling = Math.min(ceiling, ageDiscounted(r, halfLifeDays, value, now));
    return { ...r, orderScore: ceiling };
  });
}
