/**
 * Group Sync
 *
 * Rebuilds the Contract Registry for a group by scanning each repo's
 * monograph database for Route nodes and finding cross-repo HTTP contracts.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { assertNodeFloorForSqlite } from '../node-version.js';
import { monomindDir } from '../setup-dir.js';
import type { HttpContract } from './contract-registry.js';
import {
  buildContractLinks,
  extractHttpContracts,
  saveContractRegistry,
} from './contract-registry.js';
import { parseGroupConfig } from './group-config.js';

// ── Public types ──────────────────────────────────────────────────────────────

export interface GroupSyncResult {
  group: string;
  reposScanned: number;
  contractsFound: number;
  crossRepoLinks: number;
  registryPath: string;
}

// ── Implementation ────────────────────────────────────────────────────────────

/**
 * Rebuild the contract registry for a group defined by a group.yaml file.
 *
 * For each repo in the group, opens its monograph database and extracts HTTP
 * contracts. Cross-repo links are identified and persisted to a SQLite
 * registry at `<group_config_dir>/.monograph-group/<groupName>.contracts.db`.
 *
 * Repos whose database does not exist are warned and skipped.
 *
 * @param configPath - Absolute path to the group.yaml file
 * @returns Summary of what was synced
 */
export async function syncGroup(configPath: string): Promise<GroupSyncResult> {
  const config = parseGroupConfig(configPath);

  const allContracts: HttpContract[] = [];
  let reposScanned = 0;

  for (const repo of config.repos) {
    const dbPath = join(monomindDir(repo.path), 'monograph.db');
    if (!existsSync(dbPath)) {
      console.warn(`[group-sync] Skipping repo "${repo.name}": DB not found at ${dbPath}`);
      continue;
    }

    let db: Database.Database | null = null;
    try {
      assertNodeFloorForSqlite();
      db = new Database(dbPath, { readonly: true });
      const contracts = extractHttpContracts(db, repo.name);
      allContracts.push(...contracts);
      reposScanned++;
    } catch (err) {
      console.warn(`[group-sync] Error reading repo "${repo.name}": ${err}`);
    } finally {
      db?.close();
    }
  }

  const links = buildContractLinks(allContracts);

  const registryPath = join(dirname(configPath), '.monograph-group', `${config.name}.contracts.db`);

  saveContractRegistry(registryPath, links, allContracts);

  return {
    group: config.name,
    reposScanned,
    contractsFound: allContracts.length,
    crossRepoLinks: links.length,
    registryPath,
  };
}
