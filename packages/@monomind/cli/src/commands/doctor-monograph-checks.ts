/**
 * Doctor — monograph checks: installed monograph/memory packages and graph
 * freshness. Extracted from doctor-project-checks.ts.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { missingEmbeddingFiles, ROUTING_EMBEDDING_MODEL } from '../utils/embedding-models.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { type HealthCheck, MAX_DOCTOR_PKG_BYTES } from './doctor-env-checks.js';
import { monographFreshnessCore } from './doctor-graph-freshness.js';

// Resolve an installed package's package.json through Node's real ESM
// resolution algorithm instead of guessing relative node_modules layouts.
// The old candidate-path approach assumed a nested install shape that never
// matches how npm actually hoists dependencies (flat local installs, npx's
// isolated cache dir, and global installs all put @monoes/* packages as
// siblings, not nested under this package's dist/ output) — so it always
// reported "not found" even when the package was present and importable.
// import.meta.resolve() is used (rather than createRequire().resolve()())
// because @monoes/monograph and @monoes/memory are ESM-only (no "require"
// export condition), so a CJS require.resolve() fails outright even when the
// package is installed. Their exports maps also don't expose a "./package.json"
// subpath, so the entry file is resolved first and package.json is found by
// walking up from it.
function _findInstalledPackageJson(
  specifier: string,
): { path: string; pkg: Record<string, unknown> } | null {
  try {
    const entryUrl = import.meta.resolve(specifier);
    let dir = dirname(fileURLToPath(entryUrl));
    for (;;) {
      const candidate = join(dir, 'package.json');
      if (existsSync(candidate) && statSync(candidate).size <= MAX_DOCTOR_PKG_BYTES) {
        try {
          const pkg = JSON.parse(readFileSync(candidate, 'utf-8'));
          if (pkg.name === specifier) return { path: candidate, pkg };
        } catch {
          /* keep walking */
        }
      }
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
}

export async function checkMonograph(): Promise<HealthCheck> {
  const found = _findInstalledPackageJson('@monoes/monograph');
  if (found) {
    return {
      name: 'Monograph',
      status: 'pass',
      message: `v${found.pkg.version || '?'} available (knowledge graph engine)`,
    };
  }
  return {
    name: 'Monograph',
    status: 'warn',
    message: 'Package not found (knowledge graph disabled)',
    fix: 'npm install -g monomind@latest',
  };
}

export async function checkMonoesMemory(): Promise<HealthCheck> {
  // See _findInstalledPackageJson() above checkMonograph(): resolve through
  // Node's ESM module resolution instead of guessing a node_modules layout
  // that doesn't match how npm actually hoists dependencies.
  const found = _findInstalledPackageJson('@monoes/memory');
  if (found) {
    return {
      name: 'Vector Memory',
      status: 'pass',
      message: `@monoes/memory v${found.pkg.version || '?'} (HNSW search enabled)`,
    };
  }
  return {
    name: 'Vector Memory',
    status: 'warn',
    message: '@monoes/memory not installed (vector search disabled)',
    fix: 'npm install @monoes/memory',
  };
}

/** Whether the project's graph indexes tool-managed assets (.pi/, .claude agents and skills); null when unknown. */
export function readToolAssetsSetting(cwd: string): boolean | null {
  const dbPath = join(monomindDir(cwd), 'monograph.db');
  if (!existsSync(dbPath)) return null;
  try {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(`file:${dbPath}?immutable=1`, { readOnly: true });
    try {
      const row = db.prepare("SELECT value FROM index_meta WHERE key = 'tool_assets'").get() as
        | { value: string }
        | undefined;
      return row ? row.value === '1' : false;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function checkMonographFreshness(): Promise<HealthCheck> {
  const check = await monographFreshnessCore();
  const on = readToolAssetsSetting(process.cwd());
  if (on === null) return check;
  const note = `tool-asset indexing ${on ? 'on' : 'off (opt in: monomind monograph build --tool-assets)'}`;
  return { ...check, message: `${check.message} · ${note}` };
}

/**
 * Semantic (plain-language) search needs a local embedding model and vectors for
 * the graph's summaries. Without either, search quietly falls back to keywords —
 * this says so, and what to run.
 */
export async function checkMonographSemantic(
  cwd: string = process.cwd(),
  modelAvailable?: () => Promise<boolean>,
): Promise<HealthCheck> {
  const name = 'Graph semantic search';
  try {
    const dbPath = join(monomindDir(cwd), 'monograph.db');
    if (!existsSync(dbPath)) return { name, status: 'pass', message: 'No graph built yet' };
    // Immutable read-only: `doctor` must not touch the project, and a normal open of
    // a WAL database (or monograph's own openDb, which migrates) writes files.
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(`file:${dbPath}?immutable=1`, { readOnly: true });
    const count = (sql: string): number => {
      try {
        return Number((db.prepare(sql).get() as { n: number }).n);
      } catch {
        return 0; // table missing: an index from before that feature
      }
    };
    let status: { total: number; embedded: number; model: string | null; complete: boolean };
    try {
      const readMeta = (key: string): string | null => {
        try {
          return (
            (
              db.prepare('SELECT value FROM index_meta WHERE key = ?').get(key) as
                | { value: string }
                | undefined
            )?.value ?? null
          );
        } catch {
          return null;
        }
      };
      status = {
        total: count('SELECT COUNT(*) AS n FROM node_summaries_fts'),
        embedded: count(
          'SELECT COUNT(*) AS n FROM node_embeddings e JOIN node_summaries_fts s ON s.node_id = e.node_id',
        ),
        model: readMeta('embedding_model'),
        complete: readMeta('embedding_complete') === '1',
      };
    } finally {
      db.close();
    }
    if (status.total === 0)
      return {
        name,
        status: 'warn',
        message: 'Graph has no symbol summaries (built before they existed) — keyword search only',
        fix: 'mcp__monomind__monograph_build force:true',
      };
    if (process.env.MONOGRAPH_EMBED === '0')
      return {
        name,
        status: 'warn',
        message: 'Switched off (MONOGRAPH_EMBED=0) — plain-language search is keyword only',
        fix: 'unset MONOGRAPH_EMBED',
      };
    // Stored vectors are no use without a model to embed the query with (#894).
    // Checked on disk: doctor neither loads nor downloads the model.
    const available = await (
      modelAvailable ?? (async () => missingEmbeddingFiles(ROUTING_EMBEDDING_MODEL).length === 0)
    )();
    if (!available)
      return {
        name,
        status: 'warn',
        message: `Embedding model not installed — plain-language search is keyword only (${status.embedded}/${status.total} embedded)`,
        fix: 'monomind download-embeddings',
      };
    if (status.embedded >= status.total)
      return {
        name,
        status: 'pass',
        message: `${status.embedded}/${status.total} summaries embedded (${status.model})`,
      };
    const pct = Math.floor((status.embedded * 100) / status.total);
    const gated = !status.complete && status.embedded * 10 < status.total * 9;
    return {
      name,
      status: 'warn',
      message: gated
        ? `${status.embedded}/${status.total} (${pct}%) summaries embedded — search is keyword only for now until 90% is reached`
        : `${status.embedded}/${status.total} (${pct}%) summaries embedded — catching up in the background`,
      fix: 'monomind monograph embed',
    };
  } catch {
    return { name, status: 'warn', message: 'Could not check semantic search' };
  }
}
