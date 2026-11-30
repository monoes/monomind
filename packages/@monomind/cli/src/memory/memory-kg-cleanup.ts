/**
 * Memory Knowledge Graph — rolling back what the heuristic extractor claimed
 * (#906), reversibly.
 *
 * Only `heuristic` claims are withdrawn. An element another claim supports
 * stays, re-derived; one that nothing else supports is removed, unless a
 * surviving fact still points at it. Rules are never touched, and nothing is
 * merged: near-duplicate names are only reported.
 *
 * Every row an apply changes is first written to a backup file, which
 * `kgRestoreCleanup` reads back. A restore adds `heuristic` claims and nothing
 * else, whatever the file says, so it cannot raise what the graph trusts.
 */

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { mergeKey } from './entity-name-key.js';
import { bridgeDeleteEntry, bridgeGetEntry, bridgeStoreEntry } from './memory-bridge.js';
import type { DerivedClaims } from './memory-kg-claims.js';
import { restoreHeuristicClaims, withoutHeuristicClaims } from './memory-kg-claims.js';
import {
  onEdgeWritten,
  onEntryDeleted,
  onEntrySupported,
  onOriginWithdrawn,
} from './memory-kg-index.js';
import type { KgNamespaces, KgScope } from './memory-kg-model.js';
import { kgNamespaces, normalizeName, typeBucket } from './memory-kg-model.js';
import { readNameIndex, writeNameIndex } from './memory-kg-names.js';
import { rerender } from './memory-kg-rollback.js';
import type { ScannedEntry } from './memory-kg-scan.js';
import { FailureLog, scanNamespace } from './memory-kg-scan.js';

type Metadata = Record<string, unknown>;
type Kind = 'nodes' | 'edges';

interface Change {
  kind: Kind;
  entry: ScannedEntry;
  /** What is left of the row; null removes it. */
  remaining: DerivedClaims | null;
}

interface BackupEntry {
  kind: Kind;
  key: string;
  content: string;
  tags?: string[];
  hasEmbedding?: boolean;
  metadata: Metadata;
}

export interface KgCleanupResult {
  success: boolean;
  applied: boolean;
  /** `held`: only guesses support the entity, but a surviving fact names it. */
  nodes: { removed: number; withdrawn: number; held: number };
  edges: { removed: number; withdrawn: number };
  /** Entities removed (or to be removed), at most `MAX_LISTED`. */
  names: string[];
  /** Entities whose names look like spellings of one another. Nothing merges
   *  them; the caller decides. */
  nearDuplicates: string[][];
  backup?: string;
  failures?: string[];
  error?: string;
}

const MAX_LISTED = 50;
const BACKUP_VERSION = 1;

const metadataOf = (e: ScannedEntry) => (e.metadata ?? {}) as Metadata;

/** Read the graph and decide, without writing, what a cleanup would change. */
async function plan(ns: KgNamespaces, dbPath: string | undefined) {
  const changes: Change[] = [];
  const referenced = new Set<string>();
  const spellings = new Map<string, string[]>();
  let held = 0;
  const edgesRead = await scanNamespace(ns.edges, dbPath, (page) => {
    for (const entry of page) {
      const md = metadataOf(entry);
      const remaining = withoutHeuristicClaims(md);
      if (remaining !== null) referenced.add(String(md.src)).add(String(md.dst));
      if (remaining !== md)
        changes.push({ kind: 'edges', entry, remaining: remaining as DerivedClaims | null });
    }
  });
  // Edges are read first: an entity a surviving edge names cannot be removed.
  const nodesRead = await scanNamespace(ns.nodes, dbPath, (page) => {
    for (const entry of page) {
      const md = metadataOf(entry);
      const remaining = withoutHeuristicClaims(md);
      const kept = remaining !== null || referenced.has(entry.key);
      if (remaining === null && kept) held++;
      else if (remaining !== md)
        changes.push({ kind: 'nodes', entry, remaining: remaining as DerivedClaims | null });
      const type = typeBucket(typeof md.type === 'string' ? md.type : '');
      if (!kept || md.node_set === 'rules' || type === 'rule' || type === 'session') continue;
      const name = String(md.name ?? entry.key);
      const key = mergeKey(name);
      if (key)
        spellings.set(key, [...(spellings.get(key) ?? []), `${name} (${type || 'untyped'})`]);
    }
  });
  if (!edgesRead || !nodesRead) throw new Error('memory backend unavailable; nothing was changed');
  const nearDuplicates = [...spellings.values()]
    .filter((group) => group.length > 1)
    .map((group) => group.sort())
    .slice(0, MAX_LISTED);
  return { changes, held, nearDuplicates };
}

function summarize(changes: Change[], held: number) {
  const count = (kind: Kind, removed: boolean) =>
    changes.filter((c) => c.kind === kind && (c.remaining === null) === removed).length;
  return {
    nodes: { removed: count('nodes', true), withdrawn: count('nodes', false), held },
    edges: { removed: count('edges', true), withdrawn: count('edges', false) },
    names: changes
      .filter((c) => c.kind === 'nodes' && c.remaining === null)
      .map((c) => String(metadataOf(c.entry).name ?? c.entry.key))
      .slice(0, MAX_LISTED),
  };
}

/** Withdraw every heuristic claim in one scope's graph. Without `apply` only
 *  reports. Like ingest, an apply is not atomic: `failures` lists what was left
 *  alone, and the backup covers everything that may have changed. */
export async function kgCleanupHeuristic(options: {
  /** Directory the backup is written to. */
  backupDir: string;
  scope?: KgScope;
  dbPath?: string;
  apply?: boolean;
}): Promise<KgCleanupResult> {
  const { dbPath, backupDir } = options;
  const ns = kgNamespaces(options.scope);
  const apply = options.apply === true;
  const failures = new FailureLog();
  let result: KgCleanupResult = {
    success: false,
    applied: false,
    ...summarize([], 0),
    nearDuplicates: [],
  };
  try {
    const { changes, held, nearDuplicates } = await plan(ns, dbPath);
    result = { ...result, ...summarize(changes, held), nearDuplicates };
    if (!apply || !changes.length) return { ...result, success: true, applied: apply };

    // The backup lands before the first write, so an interrupted apply can
    // still be undone.
    const org = options.scope?.org?.trim() || null;
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const backup = join(backupDir, `${org ? normalizeName(org) : 'project'}-${Date.now()}.json`);
    const entries: BackupEntry[] = changes.map(({ kind, entry }) => ({
      kind,
      key: entry.key,
      content: entry.content,
      tags: entry.tags,
      hasEmbedding: entry.hasEmbedding,
      metadata: metadataOf(entry),
    }));
    writeFileSync(backup, JSON.stringify({ version: BACKUP_VERSION, org, entries }), {
      flag: 'wx',
      mode: 0o600,
    });
    result.backup = backup;
    result.applied = true;

    for (const change of changes) await withdraw(change, ns, dbPath, failures);
    return {
      ...result,
      success: !failures.failed,
      ...(failures.failed ? { failures: failures.messages, error: failures.summary() } : {}),
    };
  } catch (err) {
    return { ...result, error: err instanceof Error ? err.message : String(err) };
  }
}

async function withdraw(
  { kind, entry, remaining }: Change,
  ns: KgNamespaces,
  dbPath: string | undefined,
  failures: FailureLog,
): Promise<void> {
  const namespace = ns[kind];
  const md = metadataOf(entry);
  const current = await bridgeGetEntry({ key: entry.key, namespace, dbPath });
  if (JSON.stringify(current?.entry?.metadata) !== JSON.stringify(entry.metadata)) {
    failures.note(`${namespace}/${entry.key}: changed during the cleanup, left as it is`);
    return;
  }
  if (remaining === null) {
    const del = await bridgeDeleteEntry({ id: entry.id, namespace, dbPath });
    if (!del?.deleted) {
      failures.note(`${namespace}/${entry.key}: delete failed`);
      return;
    }
    await onEntryDeleted(
      ns,
      entry.key,
      dbPath,
      kind === 'edges' ? { src: String(md.src ?? ''), dst: String(md.dst ?? '') } : undefined,
    );
    if (kind === 'nodes' && typeof md.name === 'string') {
      const known = await readNameIndex(md.name, ns, dbPath);
      if (known === null) failures.note(`${ns.names}: name index unreadable for ${md.name}`);
      else
        await writeNameIndex(
          md.name,
          known.filter((c) => c.id !== entry.key),
          ns,
          dbPath,
          failures,
        );
    }
  } else {
    const version = current?.entry?.version;
    const res = await bridgeStoreEntry({
      key: entry.key,
      value: rerender(entry.content, md, remaining.description, false),
      namespace,
      dbPath,
      upsert: true,
      generateEmbeddingFlag: entry.hasEmbedding,
      tags: entry.tags,
      metadata: { ...md, ...remaining },
      ifVersion: typeof version === 'number' ? version : undefined,
    });
    if (failures.add(res, `${namespace}/${entry.key}`)) return;
  }
  const kept = new Set(remaining?.origin_refs ?? []);
  for (const origin of (md.origin_refs as string[] | undefined) ?? [])
    if (!kept.has(origin)) await onOriginWithdrawn(ns, namespace, entry.key, origin, dbPath);
}

/** The backup's entries, after checking the file is one of this directory's and
 *  belongs to this scope. */
function readBackup(file: string, backupDir: string, scope?: KgScope): BackupEntry[] {
  const root = realpathSync(backupDir);
  const path = realpathSync(resolve(root, file));
  if (!path.startsWith(root + sep)) throw new Error(`not a backup in ${backupDir}: ${file}`);
  const data = JSON.parse(readFileSync(path, 'utf8')) as {
    version?: number;
    org?: string | null;
    entries?: BackupEntry[];
  };
  if (data.version !== BACKUP_VERSION || !Array.isArray(data.entries))
    throw new Error(`not a cleanup backup: ${file}`);
  if ((data.org ?? null) !== (scope?.org?.trim() || null))
    throw new Error(`this backup is of ${data.org ? `org ${data.org}` : 'the project graph'}`);
  // Nodes first, so a restored edge finds its endpoints. Anything that is not a
  // graph entity or edge (a rule, say) is not restored.
  return (['nodes', 'edges'] as const).flatMap((kind) =>
    (data.entries as BackupEntry[]).filter((e) => {
      const md = e?.metadata;
      return (
        e?.kind === kind &&
        typeof e.key === 'string' &&
        e.key.startsWith(kind === 'nodes' ? 'n:' : 'e:') &&
        typeof e.content === 'string' &&
        md?.kg === (kind === 'nodes' ? 'node' : 'edge') &&
        md.node_set !== 'rules' &&
        typeBucket(typeof md.type === 'string' ? md.type : '') !== 'rule'
      );
    }),
  );
}

/** Undo a cleanup: put back the heuristic claims it withdrew. Rows changed
 *  since keep their changes; running it again adds nothing. */
export async function kgRestoreCleanup(options: {
  /** A file in `backupDir`. */
  file: string;
  backupDir: string;
  scope?: KgScope;
  dbPath?: string;
}): Promise<{ success: boolean; restored: number; failures?: string[]; error?: string }> {
  const { dbPath } = options;
  const ns = kgNamespaces(options.scope);
  const failures = new FailureLog();
  let restored = 0;
  try {
    for (const saved of readBackup(options.file, options.backupDir, options.scope)) {
      if (await restoreRow(saved, ns, dbPath, failures)) restored++;
    }
    return {
      success: !failures.failed,
      restored,
      ...(failures.failed ? { failures: failures.messages, error: failures.summary() } : {}),
    };
  } catch (err) {
    return { success: false, restored, error: err instanceof Error ? err.message : String(err) };
  }
}

async function restoreRow(
  saved: BackupEntry,
  ns: KgNamespaces,
  dbPath: string | undefined,
  failures: FailureLog,
): Promise<boolean> {
  const namespace = ns[saved.kind];
  const res = await bridgeGetEntry({ key: saved.key, namespace, dbPath });
  if (!res) {
    failures.note(`${namespace}/${saved.key}: memory backend unavailable`);
    return false;
  }
  const current = res.entry;
  // A removed row is rebuilt from the saved one, with no claims of its own.
  const base = (current?.metadata ?? {
    ...saved.metadata,
    claims: [],
    origin_refs: [],
  }) as Metadata;
  const before = restoreHeuristicClaims(base, { claims: [] });
  const derived = restoreHeuristicClaims(base, saved.metadata);
  if (derived.claims.length === before.claims.length) return false;
  if (!current && saved.kind === 'edges') {
    for (const key of [String(base.src), String(base.dst)]) {
      if (!(await bridgeGetEntry({ key, namespace: ns.nodes, dbPath }))?.found) {
        failures.note(`${namespace}/${saved.key}: an entity it names no longer exists`);
        return false;
      }
    }
  }

  const metadata: Metadata = { ...base, ...derived };
  const name = String(metadata.name ?? '');
  const type = String(metadata.type ?? 'entity');
  const nodeSet = typeof metadata.node_set === 'string' ? [normalizeName(metadata.node_set)] : [];
  const label =
    saved.kind === 'nodes' ? [normalizeName(type), ...nodeSet] : [`${metadata.relation}`];
  const wrote = await bridgeStoreEntry({
    key: saved.key,
    value: current
      ? rerender(current.content, base, derived.description, false)
      : rerender(saved.content, saved.metadata, derived.description, false),
    namespace,
    dbPath,
    upsert: true,
    generateEmbeddingFlag: current ? current.hasEmbedding : saved.hasEmbedding === true,
    tags: current?.tags ?? ['kg', ...label],
    metadata,
    ifVersion: current ? current.version : 'absent',
  });
  if (failures.add(wrote, `${namespace}/${saved.key}`)) return false;
  for (const origin of derived.origin_refs)
    await onEntrySupported(ns, namespace, saved.key, origin, dbPath);
  if (saved.kind === 'edges') {
    if (!current)
      await onEdgeWritten(ns, saved.key, String(metadata.src), String(metadata.dst), dbPath);
  } else if (name) {
    const known = await readNameIndex(name, ns, dbPath);
    if (known === null) failures.note(`${ns.names}: name index unreadable for ${name}`);
    else if (!known.some((c) => c.id === saved.key))
      await writeNameIndex(
        name,
        [...known, { id: saved.key, type: typeBucket(type) }],
        ns,
        dbPath,
        failures,
      );
  }
  return true;
}
