/**
 * Memory consolidation worker factory.
 * Ported from the deleted CLI worker-daemon (runConsolidateWorker) so the
 * .monomind/metrics/consolidation.json consumers (route-handler.cjs, doctor
 * metrics freshness) keep working.
 *
 * Extends the descriptions of well-connected knowledge-graph entities from
 * their neighbourhood. It creates no memory entries: the "RAPTOR cluster"
 * entries it used to add on every run summarised nothing and had no reader
 * (#909).
 *
 * Output schema (unchanged): { timestamp, patternsConsolidated,
 * clustersCreated, memoryCleaned, duplicatesRemoved, mode }. The two cluster
 * counts are always 0.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { monomindDir } from '../setup-dir.js';
import type { WorkerHandler, WorkerResult } from './worker-manager.js';

/**
 * Walk upward from `startDir` looking for a package.json whose "name" is
 * `@monoes/monomindcli`, returning that package's root directory. Used to
 * find the CLI when this worker is itself running from inside the CLI's own
 * process (the normal case for a globally-installed or npx-invoked CLI,
 * where there is no monorepo/node_modules layout to guess a relative path
 * for).
 */
function findCliRootFrom(startDir: string): string | null {
  let dir = startDir;
  for (let i = 0; i < 8; i++) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        if (pkg.name === '@monoes/monomindcli') return dir;
      } catch {
        /* keep walking */
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Resolve the CLI knowledge-graph module (kgConsolidateCandidates/kgIngest).
 * It lives in @monomind/cli, which this package must not depend on. There is no
 * cross-package "where is the CLI installed" convention in this monorepo, so
 * this tries, in order:
 *   1. Dev monorepo layout relative to projectRoot.
 *   2. projectRoot/node_modules/@monoes/monomindcli (CLI installed as a
 *      dependency of the target project).
 *   3. require.resolve('@monoes/monomindcli/package.json') from this module's
 *      own location — normal Node resolution, which covers local, global and
 *      npx-cache installs where hooks and cli share a resolution chain.
 *   4. Walk up from process.argv[1] to the CLI's own package.json: a global or
 *      npx CLI is itself the running process, wherever projectRoot is.
 * A candidate that doesn't resolve is skipped; if all fail, the worker reports
 * zeros.
 */
async function loadMemoryKg(projectRoot: string): Promise<{
  kgConsolidateCandidates: (
    o?: Record<string, unknown>,
  ) => Promise<Array<{ name: string; type: string; description: string; neighborhood: string[] }>>;
  kgIngest: (o: Record<string, unknown>) => Promise<{ success: boolean }>;
} | null> {
  const candidates: string[] = [
    path.join(projectRoot, 'packages', '@monomind', 'cli', 'dist', 'src', 'memory', 'memory-kg.js'),
    path.join(
      projectRoot,
      'node_modules',
      '@monoes',
      'monomindcli',
      'dist',
      'src',
      'memory',
      'memory-kg.js',
    ),
  ];
  try {
    const require = createRequire(import.meta.url);
    const cliPkgPath = require.resolve('@monoes/monomindcli/package.json');
    candidates.push(path.join(path.dirname(cliPkgPath), 'dist', 'src', 'memory', 'memory-kg.js'));
  } catch {
    /* not resolvable from here */
  }
  if (process.argv[1]) {
    const cliRoot = findCliRootFrom(path.dirname(process.argv[1]));
    if (cliRoot) candidates.push(path.join(cliRoot, 'dist', 'src', 'memory', 'memory-kg.js'));
  }
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const mod = await import(pathToFileURL(candidate).href);
      if (typeof mod.kgConsolidateCandidates === 'function' && typeof mod.kgIngest === 'function')
        return mod;
    } catch {
      /* try next */
    }
  }
  return null;
}

/** cognee consolidate_entity_descriptions, LLM-less half: fold distinct
 *  neighborhood facts into a stale entity's description. The LLM half (a live
 *  agent rewriting prose) still happens via memory_kg_ingest during sessions.
 *  The digest is ingested as `consolidated` (#905): the graph records it but
 *  it never replaces a description someone asserted. */
const KG_MAX_DESC = 2000; // mirrors memory-kg.ts MAX_DESC_LEN
function foldNeighborhood(description: string, neighborhood: string[]): string | null {
  const base = String(description || '').trim();
  const fresh = neighborhood
    .map((f) =>
      String(f || '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((f) => f.length > 3 && !base.toLowerCase().includes(f.toLowerCase().slice(0, 60)));
  if (!fresh.length) return null;
  // Extend an existing trailing Facts block instead of stacking headers.
  const digest = (
    /Facts: [^]*$/.test(base)
      ? `${base}; ${fresh.join('; ')}`
      : `${base ? `${base} ` : ''}Facts: ${fresh.join('; ')}`
  ).slice(0, KG_MAX_DESC);
  return digest.length > base.length ? digest : null; // merge keeps longer — don't resubmit no-ops
}

export function createConsolidateWorker(projectRoot: string): WorkerHandler {
  return async (): Promise<WorkerResult> => {
    const startTime = Date.now();
    const metricsDir = path.join(monomindDir(projectRoot), 'metrics');
    const consolidateFile = path.join(metricsDir, 'consolidation.json');

    if (!fs.existsSync(metricsDir)) {
      fs.mkdirSync(metricsDir, { recursive: true });
    }

    const writeMetrics = (data: Record<string, unknown>) => {
      // Atomic write: tmp + rename, so readers never see a partial file.
      const tmp = `${consolidateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, consolidateFile);
    };

    // P2-52(b): a "the process might die mid-run" placeholder is genuinely
    // useful here — opening the memory store loads an embedding model, which can
    // outlive the caller's timeout budget (session-start hooks abandon after
    // 1.5s and the hook process force-exits at 5s) — but it must never
    // clobber the last-known-good consolidation.json with zeros. Write the
    // placeholder to a SEPARATE in-progress file only; the real output path
    // is only ever touched by the final tmp+rename write below, so a killed
    // run leaves whatever real data existed from the previous successful run
    // untouched.
    const inProgressFile = `${consolidateFile}.inprogress`;
    const baseline = {
      timestamp: new Date().toISOString(),
      patternsConsolidated: 0,
      clustersCreated: 0,
      memoryCleaned: 0,
      duplicatesRemoved: 0,
      mode: 'kg-digest',
      status: 'in-progress',
    };
    try {
      fs.writeFileSync(inProgressFile, JSON.stringify(baseline, null, 2));
    } catch {
      /* non-critical */
    }

    // KG entity-description consolidation (cognee port, mechanical half).
    let kgCandidates = 0;
    let kgDescriptionsExtended = 0;
    try {
      const kg = await loadMemoryKg(projectRoot);
      if (kg) {
        const cands = await kg.kgConsolidateCandidates({ minEdges: 3, limit: 10 });
        kgCandidates = cands.length;
        const nodes = cands
          .map((c) => {
            const folded = foldNeighborhood(c.description, c.neighborhood);
            return folded ? { name: c.name, type: c.type, description: folded } : null;
          })
          .filter((n): n is { name: string; type: string; description: string } => !!n);
        if (nodes.length) {
          const r = await kg.kgIngest({
            nodes,
            edges: [],
            // One origin for every run: a dated ref made each later day a new
            // origin, so a node whose stated description keeps it a candidate
            // gained a claim a day until the ledger dropped its oldest (#909).
            // The same origin replaces its own claim instead.
            originRef: 'consolidate-worker:digest',
            method: 'consolidated',
          });
          if (r?.success) kgDescriptionsExtended = nodes.length;
        }
      }
    } catch (e) {
      if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
        console.error('[worker-consolidate] KG consolidation failed:', e);
    }

    const result = {
      timestamp: new Date().toISOString(),
      patternsConsolidated: 0,
      clustersCreated: 0,
      memoryCleaned: 0,
      duplicatesRemoved: 0,
      kgCandidates,
      kgDescriptionsExtended,
      mode: 'kg-digest',
    };

    writeMetrics(result);
    try {
      fs.unlinkSync(inProgressFile);
    } catch {
      /* already gone or never written */
    }

    return {
      worker: 'consolidate',
      success: true,
      duration: Date.now() - startTime,
      timestamp: new Date(),
      data: result,
    };
  };
}
