/**
 * Doctor — the memory knowledge graph's derived index (#909): its state per
 * graph (project and each org), edges whose endpoints are gone, and the
 * `--fix` that builds it once a graph is large enough for the full edge scan
 * search otherwise runs.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { KgScope } from '../memory/memory-kg-model.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import type { HealthCheck } from './doctor-env-checks.js';

/** Edges from which a graph should be indexed: search reads this many rows per
 *  query without one, and reports a truncated answer at 50,000. */
export const KG_INDEX_EDGE_THRESHOLD = 10_000;

export interface KgIndexCheckOptions {
  cwd?: string;
  edgeThreshold?: number;
}

interface Graph {
  label: string;
  dbPath?: string;
  scope?: KgScope;
  edges: number;
  state: string;
  /** Why the last build or update failed. */
  error?: string;
  needsBuild: boolean;
}

/** Every graph with edges: the project's, and each configured org's. */
async function graphs(options: KgIndexCheckOptions): Promise<Graph[]> {
  const { bridgeCountEntries } = await import('../memory/memory-bridge.js');
  const { kgIndexStatus } = await import('../memory/memory-kg.js');
  const { kgNamespaces } = await import('../memory/memory-kg-model.js');
  const { orgKgScope, orgMemoryDbPath } = await import('../orgrt/org-memory.js');
  const root = resolve(options.cwd ?? process.cwd());
  const targets: Array<{ label: string; dbPath?: string; scope?: KgScope }> = [
    { label: 'project' },
  ];
  const orgsDir = join(monomindDir(root), 'orgs');
  if (existsSync(orgMemoryDbPath(root)) && existsSync(orgsDir)) {
    const { listOrgConfigFiles } = await import('./org.js');
    for (const file of listOrgConfigFiles(orgsDir)) {
      const name = file.replace(/\.json$/, '');
      targets.push({
        label: `org:${name}`,
        dbPath: orgMemoryDbPath(root),
        scope: orgKgScope(name),
      });
    }
  }
  const threshold = options.edgeThreshold ?? KG_INDEX_EDGE_THRESHOLD;
  const found: Graph[] = [];
  for (const target of targets) {
    const edges = await bridgeCountEntries(kgNamespaces(target.scope).edges, target.dbPath);
    if (edges === null) throw new Error(`memory store unavailable: ${target.label}`);
    if (!edges) continue;
    const { state, error } = await kgIndexStatus(target);
    // An index that exists but is not usable is rebuilt whatever the size.
    const needsBuild = state !== 'ready' && (state !== 'absent' || edges >= threshold);
    found.push({ ...target, edges, state, error, needsBuild });
  }
  return found;
}

/** The command that rolls one origin back in the graph labelled `label`. */
function rollbackCommand(label: string): string {
  return label.startsWith('org:')
    ? `monomind org memory ${label.slice('org:'.length)} rollback <originRef>`
    : `monomind mcp exec -t memory_kg_rollback -p '{"originRef":"<originRef>"}'`;
}

export async function checkMemoryKgIndex(options: KgIndexCheckOptions = {}): Promise<HealthCheck> {
  const name = 'Memory KG Index';
  try {
    const { kgIntegrityCheck } = await import('../memory/memory-kg.js');
    const bridge = await import('../memory/memory-bridge.js');
    const parts: string[] = [];
    let dangling = 0;
    let needsBuild = false;
    const rollbacks = new Set<string>();
    for (const graph of await graphs(options)) {
      const integrity = await kgIntegrityCheck(graph);
      if (!integrity.success) throw new Error(integrity.error);
      const broken = integrity.dangling.length;
      dangling += broken;
      if (broken) rollbacks.add(rollbackCommand(graph.label));
      needsBuild ||= graph.needsBuild;
      const note = broken ? `, ${broken} dangling edge${broken === 1 ? '' : 's'}` : '';
      const why = graph.error ? ` (${graph.error})` : '';
      parts.push(`${graph.label} ${graph.edges} edges, index ${graph.state}${why}${note}`);
    }
    await bridge.shutdownBridge().catch(() => {
      /* best effort */
    });
    if (!parts.length) return { name, status: 'pass', message: 'No graph edges yet' };
    const message = parts.join(' · ');
    if (!needsBuild && !dangling) return { name, status: 'pass', message };
    return {
      name,
      status: 'warn',
      message,
      fix: needsBuild
        ? 'monomind doctor -c kg-index --fix (builds the index)'
        : `ingest the missing entity again, or roll back the origin that wrote the edge: ${[...rollbacks].join(' or ')}`,
    };
  } catch (err) {
    return {
      name,
      status: 'warn',
      message: `Check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Build the index of every graph that needs one.
 *  @returns null when none did, false when any build failed. */
export async function fixMemoryKgIndex(options: KgIndexCheckOptions = {}): Promise<boolean | null> {
  const { kgRebuildIndex } = await import('../memory/memory-kg.js');
  const bridge = await import('../memory/memory-bridge.js');
  try {
    const stale = (await graphs(options)).filter((g) => g.needsBuild);
    if (!stale.length) return null;
    let built = true;
    for (const graph of stale) built = (await kgRebuildIndex(graph)).success && built;
    return built;
  } catch {
    return false;
  } finally {
    await bridge.shutdownBridge().catch(() => {
      /* best effort */
    });
  }
}
