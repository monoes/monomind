/**
 * Get a specific entry from the memory database.
 *
 * Split out of memory-read.ts (file-size sweep). Pure move: no behaviour change.
 *
 * @module v1/cli/memory-get-entry
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { swarmDir } from '../utils/setup-dir.mjs';
import { storeFailureOf } from './memory-crud-shared.js';
import { isClosedFactRow } from './memory-kg-validity.js';
import { ensureSchemaColumns } from './memory-migrations.js';
import { getBridge, MAX_DB_FILE_BYTES } from './memory-read-bridge.js';

/**
 * Get a specific entry from the memory database
 */
export async function getEntry(options: {
  key: string;
  namespace?: string;
  dbPath?: string;
  /** Agent ID for collaborative memory promotion tracking */
  agentId?: string;
  /** Also return a knowledge-graph fact that has been closed (#905). */
  includeHistory?: boolean;
}): Promise<{
  success: boolean;
  found: boolean;
  entry?: {
    id: string;
    key: string;
    namespace: string;
    content: string;
    accessCount: number;
    createdAt: string;
    updatedAt: string;
    hasEmbedding: boolean;
    tags: string[];
    /** Epoch ms after which the entry is gone. */
    expiresAt?: number;
  };
  /** The entry exists but has expired, so it is not returned. */
  expired?: boolean;
  error?: string;
}> {
  const gone = (expiresAt?: number) => Boolean(expiresAt) && Number(expiresAt) <= Date.now();
  // ADR-053: Try SQLite-backed memory bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeGetEntry(options);
    if (bridgeResult) {
      const entry = bridgeResult.entry;
      if (gone(entry?.expiresAt)) return { success: true, found: false, expired: true };
      if (!options.includeHistory && isClosedFactRow(entry?.namespace, entry?.metadata))
        return { success: true, found: false };
      return bridgeResult;
    }
  }

  const failure = bridge ? storeFailureOf(bridge, options.dbPath) : null;
  if (failure) return { success: false, found: false, error: failure };

  // Fallback: raw sql.js
  const { key, namespace = 'default', dbPath: customPath } = options;

  const storeDir = swarmDir(process.cwd());
  const dbPath = customPath || path.join(storeDir, 'memory.db');

  try {
    if (!fs.existsSync(dbPath)) {
      return { success: false, found: false, error: 'Database not found' };
    }

    await ensureSchemaColumns(dbPath);

    const initSqlJs = (await import('sql.js')).default;
    const SQL = await initSqlJs();

    const getStat = fs.statSync(dbPath);
    if (getStat.size > MAX_DB_FILE_BYTES) {
      return {
        success: false,
        found: false,
        error: `Database file too large: ${getStat.size} bytes`,
      };
    }

    const fileBuffer = fs.readFileSync(dbPath);
    const db = new SQL.Database(fileBuffer);

    const getStmt = db.prepare(`
      SELECT id, key, namespace, content, embedding, access_count, created_at, updated_at, tags, expires_at
      FROM memory_entries
      WHERE status = 'active'
        AND key = ?
        AND namespace = ?
      LIMIT 1
    `);
    getStmt.bind([key, namespace]);
    const getRows: unknown[][] = [];
    while (getStmt.step()) {
      getRows.push(getStmt.get());
    }
    getStmt.free();
    const result = getRows.length > 0 ? [{ values: getRows }] : [];

    if (!result[0]?.values?.[0]) {
      db.close();
      return { success: true, found: false };
    }

    const [id, entryKey, ns, content, embedding, accessCount, createdAt, updatedAt, tagsJson] =
      result[0].values[0] as [
        string,
        string,
        string,
        string,
        string | null,
        number,
        string,
        string,
        string | null,
      ];

    db.close();
    const expiresAt = Number(result[0].values[0][9] ?? 0);
    if (gone(expiresAt)) return { success: true, found: false, expired: true };

    let tags: string[] = [];
    if (tagsJson) {
      try {
        tags = JSON.parse(tagsJson);
      } catch {
        // Invalid JSON
      }
    }

    return {
      success: true,
      found: true,
      entry: {
        id: String(id),
        key: entryKey || String(id),
        namespace: ns || 'default',
        content: content || '',
        accessCount: (accessCount || 0) + 1,
        createdAt: createdAt || new Date().toISOString(),
        updatedAt: updatedAt || new Date().toISOString(),
        hasEmbedding: !!embedding && embedding.length > 10,
        tags,
        ...(expiresAt ? { expiresAt } : {}),
      },
    };
  } catch (error) {
    return {
      success: false,
      found: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
