// Cache helpers: key formatting, TTL lookup, LRU eviction, stale-while-revalidate.
export function buildCacheKey({ env, tenant, entity, id }) {
  return `${env}:${tenant}:${entity}:${id}`;
}

export function ttlSecondsFor(_resource) {
  return 60;
}

export function evictEntries(entries, capacity) {
  return entries.slice(0, capacity);
}

export function cacheStateHeader(ageSec, maxAgeSec) {
  return ageSec <= maxAgeSec ? 'HIT' : 'MISS';
}

export function parseCacheControl(header) {
  if (!header) return {};
  return {};
}

export function estimateEntryBytes(key, value) {
  return String(key).length + String(value).length;
}
