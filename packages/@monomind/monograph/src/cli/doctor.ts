/**
 * runDoctor — Platform health checks for the Monograph knowledge graph.
 *
 * Checks:
 * 1. Node.js version (must be >= 22.12.0)
 * 2. SQLite DB file exists at .monomind/monograph.db
 * 3. SQLite DB is readable (SELECT 1)
 * 4. DB node count (warns if graph not built)
 * 5. Disk space (warns if < 100 MB free)
 * 6. Tree-sitter availability
 */

import { existsSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertNodeFloorForSqlite,
  checkNodeEngineFloor,
  MIN_NODE_VERSION,
} from '../node-version.js';
import { monomindDir } from '../setup-dir.js';

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
}

export interface DoctorResult {
  checks: DoctorCheck[];
  /** true if no 'error' level checks */
  healthy: boolean;
}

// ─── Individual checks ────────────────────────────────────────────────────────

// i-090 / #959: better-sqlite3 13.x requires N-API >= 10 (Node 22.14+, 23.6+, 24+);
// recommend >= 22.22.0 matching engines.node in package.json.
export function checkNodeVersion(version?: string, napiVersion?: string | number): DoctorCheck {
  const requiredLabel = MIN_NODE_VERSION;
  const check = checkNodeEngineFloor(version, napiVersion);
  const label = check.current;
  if (check.ok) {
    return {
      name: 'Node version',
      status: 'ok',
      message: `${label} (>= ${requiredLabel} required)`,
    };
  }
  const major = Number.parseInt(label.replace(/^v/, '').split('.')[0], 10);
  if (major >= 18) {
    return {
      name: 'Node version',
      status: 'warn',
      message: `${label} (>= ${requiredLabel} required)`,
    };
  }
  return {
    name: 'Node version',
    status: 'error',
    message: `${label} — Node >= ${requiredLabel} is required`,
  };
}

function checkDbExists(dbPath: string): DoctorCheck {
  if (existsSync(dbPath)) {
    return { name: 'SQLite DB exists', status: 'ok', message: dbPath };
  }
  return {
    name: 'SQLite DB exists',
    status: 'error',
    message: `DB not found at ${dbPath} — run monograph build first`,
  };
}

async function checkDbReadable(dbPath: string): Promise<DoctorCheck> {
  try {
    assertNodeFloorForSqlite();
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(dbPath, { readonly: true });
    db.prepare('SELECT 1').get();
    db.close();
    return { name: 'SQLite DB readable', status: 'ok', message: 'SELECT 1 passed' };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { name: 'SQLite DB readable', status: 'error', message: msg };
  }
}

async function checkNodeCount(dbPath: string): Promise<DoctorCheck> {
  try {
    assertNodeFloorForSqlite();
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare('SELECT COUNT(*) AS n FROM nodes').get() as { n: number } | undefined;
    db.close();
    const count = row?.n ?? 0;
    if (count === 0) {
      return {
        name: 'DB node count',
        status: 'warn',
        message: '0 nodes — graph not built yet. Run monograph build.',
      };
    }
    return { name: 'DB node count', status: 'ok', message: `${count} nodes indexed` };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { name: 'DB node count', status: 'warn', message: `Could not read node count: ${msg}` };
  }
}

function checkDiskSpace(repoPath: string): DoctorCheck {
  const MIN_FREE_BYTES = 100 * 1024 * 1024; // 100 MB
  try {
    if (typeof statfsSync !== 'function') {
      return {
        name: 'Disk space',
        status: 'ok',
        message: 'statfsSync not available on this platform — skipped',
      };
    }
    const stats = statfsSync(repoPath);
    const freeBytes = stats.bsize * stats.bavail;
    const freeMB = Math.round(freeBytes / (1024 * 1024));
    if (freeBytes < MIN_FREE_BYTES) {
      return {
        name: 'Disk space',
        status: 'warn',
        message: `Only ${freeMB} MB free — less than 100 MB recommended`,
      };
    }
    return { name: 'Disk space', status: 'ok', message: `${freeMB} MB free` };
  } catch {
    // statfsSync may throw on some platforms (e.g. Windows)
    return {
      name: 'Disk space',
      status: 'ok',
      message: 'Disk space check not supported on this platform — skipped',
    };
  }
}

async function checkTreeSitter(): Promise<DoctorCheck> {
  try {
    // Grammars are vendored WASM files loaded by web-tree-sitter — no native
    // module involved. Probe for the TypeScript grammar at its resolved path.
    const { accessSync } = await import('node:fs');
    const { resolveWasmPath } = await import('../parsers/loader.js');
    accessSync(resolveWasmPath('tree-sitter-typescript.wasm'));
    return { name: 'Tree-sitter', status: 'ok', message: 'WASM grammars available' };
  } catch {
    return {
      name: 'Tree-sitter',
      status: 'warn',
      message: 'WASM grammars not found — reinstall @monoes/monograph to restore code parsing',
    };
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Run all platform health checks and return a structured result.
 *
 * @param repoPath - Absolute path to the repository root
 * @returns DoctorResult with individual check outcomes and overall health
 *
 * @example
 * const result = await runDoctor('/path/to/repo');
 * if (!result.healthy) console.error('Some checks failed.');
 */
export async function runDoctor(repoPath: string): Promise<DoctorResult> {
  const dbPath = join(monomindDir(repoPath), 'monograph.db');

  const checks: DoctorCheck[] = [];

  // 1. Node version
  checks.push(checkNodeVersion());

  // 2. DB file existence
  const dbExistsCheck = checkDbExists(dbPath);
  checks.push(dbExistsCheck);

  // 3. DB readable (only if DB exists)
  if (dbExistsCheck.status !== 'error') {
    checks.push(await checkDbReadable(dbPath));
    checks.push(await checkNodeCount(dbPath));
  } else {
    checks.push({
      name: 'SQLite DB readable',
      status: 'error',
      message: 'Skipped — DB file not found',
    });
    checks.push({
      name: 'DB node count',
      status: 'error',
      message: 'Skipped — DB file not found',
    });
  }

  // 4. Disk space
  checks.push(checkDiskSpace(repoPath));

  // 5. Tree-sitter
  checks.push(await checkTreeSitter());

  const healthy = checks.every((c) => c.status !== 'error');

  return { checks, healthy };
}
