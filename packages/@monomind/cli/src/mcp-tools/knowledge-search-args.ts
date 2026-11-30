/**
 * Argument checks of `knowledge_search`. An unknown store used to search every
 * store, and an unknown surface searched nothing and answered "no results".
 */

const STORES = ['project', 'global', 'all'];
const SURFACES = ['chunks', 'kg', 'rules', 'memory'];

/** What is wrong with `store` or `surfaces`, naming the accepted values. */
export function knowledgeSearchArgError(input: Record<string, unknown>): string | null {
  const { store, surfaces } = input;
  if (store != null && !STORES.includes(store as string))
    return `Unknown store ${JSON.stringify(store)}. Use one of: ${STORES.join(', ')}`;
  if (surfaces == null) return null;
  const accepted = `Use any of: ${SURFACES.join(', ')}`;
  if (!Array.isArray(surfaces)) return `surfaces must be an array. ${accepted}`;
  const unknown = surfaces.filter((s) => !SURFACES.includes(s));
  return unknown.length
    ? `Unknown surface(s) ${unknown.map((s) => JSON.stringify(s)).join(', ')}. ${accepted}`
    : null;
}
