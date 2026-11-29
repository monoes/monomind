/**
 * Which stores exist, which of their entries should have a vector, how many do,
 * and filling in the rest (#897). Shared by `memory backfill`, `memory stats`
 * and `doctor`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { hasKnowledgeMetadata, liveContentHashes } from '../knowledge/document-index.js';
import { globalBrainRoot, KNOWLEDGE_NS_PREFIX } from '../knowledge/document-store.js';
import { listProfileScopes, profileStoreDir } from '../knowledge/profile-store.js';
import { orgMemoryDbPath } from '../orgrt/org-memory.js';
import {
  bridgeBackfillEmbeddings,
  bridgeEmbeddingCoverage,
  bridgeGetBackendStats,
  bridgeGetDbPath,
  GLOBAL_BRAIN,
  getProjectRoot,
} from './memory-bridge.js';
import {
  KG_ADJ_NS,
  KG_EDGES_NS,
  KG_INDEX_STATUS_NS,
  KG_NAMES_NS,
  KG_ORIGIN_IDX_NS,
} from './memory-kg-model.js';

/** Reference and ledger namespaces: written without vectors on purpose, and
 *  read by key. Each may carry an `:org:<name>` suffix. */
const UNEMBEDDED_NAMESPACES = [
  KG_EDGES_NS,
  KG_NAMES_NS,
  KG_ADJ_NS,
  KG_ORIGIN_IDX_NS,
  KG_INDEX_STATUS_NS,
  'sessions',
  'feedback',
  'causal',
];

export function isEmbeddingNamespace(namespace: string): boolean {
  return !UNEMBEDDED_NAMESPACES.some((n) => namespace === n || namespace.startsWith(`${n}:`));
}

export interface MemoryStore {
  /** `project`, `global`, `profile:<id>` or `org`. */
  name: string;
  dbPath?: string;
  /** Where the store's document metadata log lives, when it holds documents. */
  knowledgeRoot?: string;
}

const hasDatabase = (store: MemoryStore): boolean => {
  const dir = bridgeGetDbPath(store.dbPath);
  // The bridge redirects a path it does not accept to the project store.
  if (store.name !== 'project' && dir === bridgeGetDbPath()) return false;
  return fs.existsSync(path.join(dir, 'memory.db'));
};

/** Every store that exists on disk: nothing is created by looking. */
export function listMemoryStores(cwd = process.cwd()): MemoryStore[] {
  const root = getProjectRoot();
  const profiles = listProfileScopes().map((scope) => ({
    name: scope,
    dbPath: profileStoreDir(scope),
    knowledgeRoot: profileStoreDir(scope),
  }));
  const orgDirs = new Set([orgMemoryDbPath(root), orgMemoryDbPath(path.resolve(cwd))]);
  const stores: MemoryStore[] = [
    { name: 'project', knowledgeRoot: root },
    { name: 'global', dbPath: GLOBAL_BRAIN, knowledgeRoot: globalBrainRoot() },
    ...profiles,
    ...[...orgDirs].map((dbPath) => ({ name: 'org', dbPath })),
  ];
  return stores.filter(hasDatabase);
}

/** Embedding namespaces of a store, each with the filter that keeps superseded
 *  document chunks out: those are never searched, so never embedded. */
async function targets(store: MemoryStore) {
  const stats = await bridgeGetBackendStats(store.dbPath);
  if (!stats) throw new Error('memory store unavailable');
  const root = store.knowledgeRoot;
  const judged = root !== undefined && hasKnowledgeMetadata(root);
  return Object.keys(stats.entriesByNamespace)
    .filter(isEmbeddingNamespace)
    .sort()
    .map((namespace) => ({
      namespace,
      dbPath: store.dbPath,
      ...(judged && namespace.startsWith(KNOWLEDGE_NS_PREFIX)
        ? {
            liveDocHashes: [
              ...liveContentHashes(root, namespace.slice(KNOWLEDGE_NS_PREFIX.length)),
            ],
          }
        : {}),
    }));
}

export interface StoreCoverage {
  store: string;
  total: number;
  embedded: number;
  namespaces: Array<{ namespace: string; total: number; embedded: number }>;
  /** Why the store could not be read. */
  error?: string;
}

export async function storeCoverage(store: MemoryStore): Promise<StoreCoverage> {
  const coverage: StoreCoverage = { store: store.name, total: 0, embedded: 0, namespaces: [] };
  try {
    for (const target of await targets(store)) {
      const { total, embedded } = await bridgeEmbeddingCoverage(target);
      if (!total) continue;
      coverage.total += total;
      coverage.embedded += embedded;
      coverage.namespaces.push({ namespace: target.namespace, total, embedded });
    }
  } catch (e) {
    coverage.error = e instanceof Error ? e.message : String(e);
  }
  return coverage;
}

/** `95% (190/200)`; a store with nothing to embed is fully covered. */
export function describeCoverage({ total, embedded }: { total: number; embedded: number }): string {
  const percent = total ? Math.floor((embedded / total) * 100) : 100;
  return `${percent}% (${embedded}/${total})`;
}

export interface StoreBackfill {
  store: string;
  available: boolean;
  embedded: number;
  failed: number;
  error?: string;
}

/** Give every entry of a store's embedding namespaces a vector. */
export async function backfillStore(store: MemoryStore): Promise<StoreBackfill> {
  const done: StoreBackfill = { store: store.name, available: true, embedded: 0, failed: 0 };
  try {
    for (const target of await targets(store)) {
      const result = await bridgeBackfillEmbeddings(target);
      if (!result.available) return { ...done, available: false };
      done.embedded += result.embedded;
      done.failed += result.failed;
      done.error ??= result.error;
    }
  } catch (e) {
    done.failed++;
    done.error ??= e instanceof Error ? e.message : String(e);
  }
  return done;
}
