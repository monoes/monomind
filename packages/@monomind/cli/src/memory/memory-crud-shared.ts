/**
 * Memory Write Operations — shared helpers
 * Split out of memory-crud.ts (file-size sweep). Pure move.
 *
 * @module v1/cli/memory-crud
 */

/** Maximum SQLite database file size accepted before read (256 MB). */
export const MAX_DB_FILE_BYTES = 256 * 1024 * 1024;

/** Why the bridge's own store cannot be used. A caller must report this and
 *  stop: the raw sql.js fallback reads and writes a different, legacy file. */
export function storeFailureOf(bridge: object, dbPath?: string): string | null {
  if (!('bridgeStoreFailure' in bridge)) return null;
  return (bridge as typeof import('./memory-bridge.js')).bridgeStoreFailure(dbPath);
}

// ADR-053: Lazy import of memory bridge
let _bridge: typeof import('./memory-bridge.js') | null | undefined;
export async function getBridge(): Promise<typeof import('./memory-bridge.js') | null> {
  if (_bridge === null) return null;
  if (_bridge) return _bridge;
  try {
    _bridge = await import('./memory-bridge.js');
    return _bridge;
  } catch {
    _bridge = null;
    return null;
  }
}
