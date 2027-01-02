/**
 * MCP Tool backing for monograph_group_list
 *
 * Returns metadata for each repo in a group: index timestamp and node count.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { parseGroupConfig } from '../groups/group-config.js';
import { assertNodeFloorForSqlite } from '../node-version.js';
import { monomindDir } from '../setup-dir.js';

export interface GroupRepoInfo {
  name: string;
  path: string;
  indexedAt: string | null;
  nodeCount: number;
  error?: string;
}

export interface GroupListResult {
  groups: GroupInfo[];
}

export interface GroupInfo {
  name: string;
  repos: GroupRepoInfo[];
}

function getRepoDbPath(repoPath: string): string {
  return join(monomindDir(repoPath), 'monograph.db');
}

function readRepoStats(repoPath: string): {
  indexedAt: string | null;
  nodeCount: number;
  error?: string;
} {
  const dbPath = getRepoDbPath(repoPath);
  if (!existsSync(dbPath)) {
    return { indexedAt: null, nodeCount: 0, error: 'index not found' };
  }

  let db: Database.Database | null = null;
  try {
    assertNodeFloorForSqlite();
    db = new Database(dbPath, { readonly: true });

    const metaRow = db.prepare(`SELECT value FROM index_meta WHERE key = 'indexed_at'`).get() as
      | { value: string }
      | undefined;

    const countRow = db.prepare(`SELECT COUNT(*) as cnt FROM nodes`).get() as { cnt: number };

    return { indexedAt: metaRow?.value ?? null, nodeCount: countRow.cnt };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { indexedAt: null, nodeCount: 0, error: message };
  } finally {
    db?.close();
  }
}

/**
 * Get list information for all repos in a group.
 *
 * @param configPath - Path to group.yaml (defaults to ./group.yaml)
 */
export async function getGroupList(configPath?: string): Promise<GroupListResult> {
  const resolvedPath = configPath ?? join(process.cwd(), 'group.yaml');
  const config = parseGroupConfig(resolvedPath);

  const repos: GroupRepoInfo[] = config.repos.map((repo) => {
    const { indexedAt, nodeCount, error } = readRepoStats(repo.path);
    return {
      name: repo.name,
      path: repo.path,
      indexedAt,
      nodeCount,
      ...(error ? { error } : {}),
    };
  });

  return {
    groups: [
      {
        name: config.name,
        repos,
      },
    ],
  };
}
