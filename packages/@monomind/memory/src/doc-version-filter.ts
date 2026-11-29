/**
 * Live-document filter for `doc:<hash>:<index>` keys.
 *
 * Applied inside each read, so superseded chunks never take a slot in a LIMIT
 * or a top-k. Filtering after the fetch loses: once old versions outnumber the
 * page size, nothing current is left to return (#896).
 *
 * @module v1/memory/doc-version-filter
 */

/** SQL condition keeping non-document keys and the listed hashes. Takes one
 *  parameter: `liveDocHashesParam(hashes)`. */
export function liveDocSql(keyColumn: string): string {
  const rest = `substr(${keyColumn}, 5)`;
  return `(${keyColumn} NOT GLOB 'doc:*'
    OR substr(${rest}, 1, instr(${rest} || ':', ':') - 1) IN (SELECT value FROM json_each(?)))`;
}

export function liveDocHashesParam(hashes: readonly string[]): string {
  return JSON.stringify(hashes);
}

/** The same rule for rows already in memory (the ANN path). */
export function liveDocKeyFilter(hashes?: readonly string[]): ((key: string) => boolean) | null {
  if (!hashes) return null;
  const live = new Set(hashes);
  return (key) => !key.startsWith('doc:') || live.has(key.split(':')[1] ?? '');
}
