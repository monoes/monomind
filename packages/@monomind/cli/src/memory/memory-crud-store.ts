/**
 * Memory Write Operations — storeEntry
 * Split out of memory-crud.ts (file-size sweep). Pure move.
 *
 * @module v1/cli/memory-crud
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { withDbLock } from '../utils/db-mutex.js';
import { swarmDir } from '../utils/setup-dir.mjs';
import { generateEmbedding } from './embedding-operations.js';
import { secureDbFilePermissions } from './file-permissions.js';
import { getBridge, MAX_DB_FILE_BYTES, storeFailureOf } from './memory-crud-shared.js';
import { ensureSchemaColumns } from './memory-migrations.js';

/**
 * Store an entry directly using sql.js
 * This bypasses MCP and writes directly to the database
 */
export async function storeEntry(options: {
  key: string;
  value: string;
  namespace?: string;
  generateEmbeddingFlag?: boolean;
  tags?: string[];
  ttl?: number;
  /** Absolute expiry (epoch ms), for restoring an entry; overrides `ttl`. */
  expiresAt?: number;
  dbPath?: string;
  upsert?: boolean;
  /** Merged into the entry's metadata. The sql.js fallback does not keep it. */
  metadata?: Record<string, unknown>;
}): Promise<{
  success: boolean;
  id: string;
  embedding?: { dimensions: number; model: string };
  /** True when a plain store (no `upsert`) found the key taken. */
  exists?: boolean;
  error?: string;
}> {
  // ADR-053: Try SQLite-backed memory bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeStoreEntry(options);
    if (bridgeResult) return bridgeResult;
    const failure = storeFailureOf(bridge, options.dbPath);
    if (failure) return { success: false, id: '', error: failure };
  }

  // Fallback: raw sql.js
  const {
    key,
    value,
    namespace = 'default',
    generateEmbeddingFlag = true,
    tags = [],
    ttl,
    expiresAt,
    dbPath: customPath,
    upsert = false,
  } = options;

  const storeDir = path.resolve(swarmDir(process.cwd()));
  const dbPath = customPath ? path.resolve(customPath) : path.join(storeDir, 'memory.db');

  try {
    if (!fs.existsSync(dbPath)) {
      return {
        success: false,
        id: '',
        error: 'Database not initialized. Run: monomind memory init',
      };
    }

    await ensureSchemaColumns(dbPath);

    return await withDbLock(dbPath, async () => {
      const initSqlJs = (await import('sql.js')).default;
      const SQL = await initSqlJs();

      const storeStat = fs.statSync(dbPath);
      if (storeStat.size > MAX_DB_FILE_BYTES) {
        return {
          success: false,
          id: '',
          error: `Database file too large: ${storeStat.size} bytes`,
        };
      }

      const fileBuffer = fs.readFileSync(dbPath);
      const db = new SQL.Database(fileBuffer);

      let id = `entry_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      let existingCreatedAt: number | null = null;
      let matchedExisting = false;
      if (upsert) {
        const existingIdResult = db.exec(
          "SELECT id, created_at FROM memory_entries WHERE key = ? AND namespace = ? AND status = 'active' LIMIT 1",
          [key, namespace],
        );
        const existingRow = existingIdResult[0]?.values?.[0];
        const existingId = existingRow?.[0];
        if (typeof existingId === 'string') {
          id = existingId;
          matchedExisting = true;
          const createdAt = existingRow?.[1];
          if (typeof createdAt === 'number') existingCreatedAt = createdAt;
        }
      }
      const now = Date.now();
      if (!upsert) {
        const clash = db.exec(
          "SELECT id FROM memory_entries WHERE key = ? AND namespace = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) LIMIT 1",
          [key, namespace, now],
        )[0]?.values?.[0]?.[0];
        if (clash !== undefined) {
          db.close();
          return {
            success: false,
            exists: true,
            id: String(clash),
            error: `Key "${key}" already exists in namespace "${namespace}": use --upsert to update it (upsert: true from code).`,
          };
        }
      }
      const createdAt = existingCreatedAt ?? now;
      const expiry = expiresAt ?? (ttl ? now + ttl * 1000 : null);

      let embeddingJson: string | null = null;
      let embeddingDimensions: number | null = null;
      let embeddingModel: string | null = null;

      if (generateEmbeddingFlag && value.length > 0) {
        const embResult = await generateEmbedding(value);
        embeddingJson = JSON.stringify(embResult.embedding);
        embeddingDimensions = embResult.dimensions;
        embeddingModel = embResult.model;
      }

      const isUpdate = upsert && matchedExisting;
      if (isUpdate) {
        // #88: upsert against an existing row must UPDATE in place. The old
        // INSERT OR REPLACE omitted access_count, confidence, importance_score,
        // last_accessed_at, owner_id, agent_id, session_id and hardcoded
        // metadata '{}' — every update silently wiped all learned stats.
        db.run(
          `UPDATE memory_entries SET
           content = ?,
           embedding = ?,
           embedding_dimensions = ?,
           embedding_model = ?,
           tags = ?,
           updated_at = ?,
           expires_at = ?
         WHERE id = ?`,
          [
            value,
            embeddingJson,
            embeddingDimensions,
            embeddingModel,
            tags.length > 0 ? JSON.stringify(tags) : null,
            now,
            expiry,
            id,
          ],
        );
      } else {
        const insertSql = `INSERT INTO memory_entries (
          id, key, namespace, content, type,
          embedding, embedding_dimensions, embedding_model,
          tags, metadata, created_at, updated_at, expires_at, status
        ) VALUES (?, ?, ?, ?, 'semantic', ?, ?, ?, ?, ?, ?, ?, ?, 'active')`;

        db.run(insertSql, [
          id,
          key,
          namespace,
          value,
          embeddingJson,
          embeddingDimensions,
          embeddingModel,
          tags.length > 0 ? JSON.stringify(tags) : null,
          '{}',
          createdAt,
          now,
          expiry,
        ]);
      }

      // Save atomically
      const data = db.export();
      const dbTmpStore = `${dbPath}.tmp`;
      fs.writeFileSync(dbTmpStore, Buffer.from(data));
      fs.renameSync(dbTmpStore, dbPath);
      secureDbFilePermissions(dbPath);
      db.close();

      return {
        success: true,
        id,
        embedding: embeddingJson
          ? { dimensions: embeddingDimensions!, model: embeddingModel! }
          : undefined,
      };
    });
  } catch (error) {
    return {
      success: false,
      id: '',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
