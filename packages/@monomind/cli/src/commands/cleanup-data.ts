/**
 * Cleanup — orphaned per-project data pruning (--data): ~/.monomind/projects
 * dirs and ~/.monomind-projects.json registry entries whose project is gone.
 * Extracted from cleanup.ts.
 *
 * A gone directory does not prove the data is unwanted: a renamed or moved
 * project's store looks the same, and `memory relink` can give it back. A
 * store that still holds data is therefore only deleted with --purge-data.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFile } from '../init/fs-helpers.js';
import { inspectStore } from '../memory/memory-store-health.js';
import { output } from '../output.js';
import type { CommandResult } from '../types.js';
import { isProvablyDeleted } from './cleanup-origin.js';
import type { StaleScratchItem } from './cleanup-scratch.js';

/** A prunable directory and the project it was recorded for. */
export interface ProjectDataItem extends StaleScratchItem {
  /** From `origin.json`; null when the directory cannot say. */
  origin: string | null;
}

/** What a project data directory still holds. */
export interface StoreContents {
  /** Entries in the databases that could be read. */
  entries: number;
  /** Data that cannot be counted, and why. */
  uncounted: string[];
}

/**
 * Count what `dir` (a project data dir, or its `lancedb/`) holds. Reads only.
 * Anything that cannot be counted is reported as held, never as empty.
 */
export function inspectProjectData(dir: string): StoreContents {
  const found: StoreContents = { entries: 0, uncounted: [] };
  for (const folder of [dir, join(dir, 'lancedb')]) {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch (err) {
      const { code, message } = err as NodeJS.ErrnoException;
      if (code !== 'ENOENT') found.uncounted.push(`${folder} cannot be counted (${message})`);
      continue;
    }
    if (names.some((n) => n.endsWith('.lance') || n === '__manifest')) {
      found.uncounted.push(`LanceDB data in ${folder} cannot be counted`);
    }
    for (const name of names.filter((n) => n.endsWith('.db'))) {
      const store = inspectStore(join(folder, name));
      if (store.state === 'ok') found.entries += store.entries ?? 0;
      else if (store.state !== 'absent') {
        found.uncounted.push(`${store.path} cannot be counted (${store.reason})`);
      }
    }
  }
  return found;
}

/** Orphaned per-project data (--data): ~/.monomind/projects/<slug> dirs whose
 * source project is gone, plus dead lancedb/ dirs left by the pre-2.3.1 engine. */
const UNKNOWN_DIR_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Entries of the project registry (~/.monomind-projects.json, written by
 * `init` for `init upgrade --all`) whose project was deleted, by the same rule
 * as project-data dirs. Exported for tests; unreadable registry → none.
 */
export function findStaleRegistryEntries(registryPath: string): string[] {
  try {
    const reg = JSON.parse(readFileSync(registryPath, 'utf-8')) as { projects?: unknown };
    if (!Array.isArray(reg.projects)) return [];
    return reg.projects.filter(
      (p): p is string => typeof p === 'string' && p.length > 0 && isProvablyDeleted(p),
    );
  } catch {
    return [];
  }
}

/** Rewrite the registry without `stale`, re-read first so a concurrent `init` registration survives. */
export function pruneRegistryEntries(registryPath: string, stale: string[]): number {
  const reg = JSON.parse(readFileSync(registryPath, 'utf-8')) as { projects: unknown[] };
  const drop = new Set(stale);
  const kept = reg.projects.filter((p) => !(typeof p === 'string' && drop.has(p)));
  const removed = reg.projects.length - kept.length;
  if (removed > 0) {
    reg.projects = kept;
    atomicWriteFile(registryPath, JSON.stringify(reg, null, 2), 'utf-8');
  }
  return removed;
}

/**
 * Find prunable entries under the per-project data base (default
 * ~/.monomind/projects). Exported for tests — `baseDir`/`now` injectable.
 *
 * Classification per dir:
 * - `origin.json` present and its recorded path still exists → keep the dir,
 *   but flag a leftover `lancedb/` subdir (dead since the SQLite engine swap).
 * - `origin.json` present, recorded path provably deleted (not merely on an
 *   unmounted volume, see {@link isProvablyDeleted}) → orphaned → prune.
 * - no `origin.json` (pre-2.3.1 dirs can't prove their origin) → prune only
 *   when untouched for {@link UNKNOWN_DIR_MAX_AGE_MS} — or immediately with
 *   `--aggressive`, which treats unprovable dirs as junk (safe: every live
 *   project rewrites origin.json on its next memory access).
 */
export function findOrphanedProjectData(
  baseDir: string,
  now: number,
  aggressive: boolean,
): ProjectDataItem[] {
  const out: ProjectDataItem[] = [];
  if (!existsSync(baseDir)) return out;
  for (const name of readdirSync(baseDir)) {
    if (name.startsWith('.')) continue;
    const dir = join(baseDir, name);
    try {
      if (!lstatSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    // Staleness must consider the files writes actually touch: appends to
    // lancedb/memory.db and origin.json refreshes do NOT bump the slug dir's
    // own mtime, so an actively-used project would otherwise look 30d stale.
    const mtimeOf = (p: string): number => {
      try {
        return lstatSync(p).mtimeMs;
      } catch {
        return 0;
      }
    };
    const mtime = Math.max(
      mtimeOf(dir),
      mtimeOf(join(dir, 'origin.json')),
      mtimeOf(join(dir, 'lancedb', 'memory.db')),
      mtimeOf(join(dir, 'memory.db')),
    );
    const originFile = join(dir, 'origin.json');
    let originPath: string | null = null;
    let hasOrigin = false;
    try {
      originPath = String(JSON.parse(readFileSync(originFile, 'utf-8')).path ?? '');
      hasOrigin = originPath.length > 0;
    } catch {
      /* no/corrupt marker */
    }
    if (hasOrigin && originPath && existsSync(originPath)) {
      // NOTE: the directory is *named* lancedb for historical reasons, but the
      // current SQLite engine keeps its LIVE memory.db inside it. Only genuine
      // LanceDB leftovers (*.lance datasets, no memory.db) are dead weight.
      const lance = join(dir, 'lancedb');
      if (existsSync(lance) && !existsSync(join(lance, 'memory.db'))) {
        let hasLanceData = false;
        try {
          hasLanceData = readdirSync(lance).some((f) => f.endsWith('.lance') || f === '__manifest');
        } catch {
          /* unreadable — leave it */
        }
        if (hasLanceData)
          out.push({
            path: lance,
            description: 'dead lancedb store',
            origin: originPath,
            size: 0,
          });
      }
      continue;
    }
    if (hasOrigin && originPath) {
      // An unmounted volume / disconnected network share makes the whole
      // subtree vanish temporarily, and that must never count as "project
      // deleted" — see isProvablyDeleted.
      if (isProvablyDeleted(originPath)) {
        out.push({
          path: dir,
          description: 'orphaned project data, origin gone',
          origin: originPath,
          size: 0,
        });
      }
    } else if (aggressive || now - mtime > UNKNOWN_DIR_MAX_AGE_MS) {
      out.push({
        path: dir,
        description: aggressive
          ? 'unverifiable project data (no origin marker)'
          : 'unverifiable project data (untouched >30d)',
        origin: null,
        size: 0,
      });
    }
  }
  return out;
}

function describeItem(item: ProjectDataItem, held: StoreContents): string {
  const count = `${held.entries} ${held.entries === 1 ? 'entry' : 'entries'}`;
  const parts = [`origin: ${item.origin ?? 'unknown'}`, count, ...held.uncounted];
  return `${item.path}  (${item.description}; ${parts.join('; ')})`;
}

const holdsData = ({ held }: { held: StoreContents }): boolean =>
  held.entries > 0 || held.uncounted.length > 0;

/** `cleanup --data`: preview, or with `dryRun: false` prune. */
export function runDataCleanup(options: {
  dryRun: boolean;
  aggressive: boolean;
  /** Also delete stores that still hold data. */
  purgeData: boolean;
}): CommandResult {
  const { dryRun } = options;
  const baseDir = join(homedir(), '.monomind', 'projects');
  output.writeln();
  output.writeln(
    output.bold(
      dryRun ? 'Monomind Project-Data Cleanup (dry run)' : 'Monomind Project-Data Cleanup',
    ),
  );
  output.writeln();
  const candidates = findOrphanedProjectData(baseDir, Date.now(), options.aggressive).map(
    (item) => ({ item, held: inspectProjectData(item.path) }),
  );
  const registryPath = join(homedir(), '.monomind-projects.json');
  const staleRegistryEntries = findStaleRegistryEntries(registryPath);
  if (candidates.length === 0 && staleRegistryEntries.length === 0) {
    output.writeln(output.info('No orphaned project data found.'));
    return { success: true, message: 'Nothing to clean' };
  }
  const kept = options.purgeData ? [] : candidates.filter(holdsData);
  const orphans = candidates.filter((c) => !kept.includes(c));

  let removed = 0;
  for (const { item, held } of orphans) {
    output.writeln(`  ${dryRun ? 'would remove' : 'removing'}: ${describeItem(item, held)}`);
    if (!dryRun) {
      try {
        rmSync(item.path, { recursive: true, force: true });
        removed++;
      } catch {
        /* skip unremovable */
      }
    }
  }
  for (const { item, held } of kept) {
    output.writeln(output.warning(`  keeping: ${describeItem(item, held)}`));
  }
  for (const p of staleRegistryEntries) {
    output.writeln(
      `  ${dryRun ? 'would unregister' : 'unregistering'}: ${p}  (project gone, in ${registryPath})`,
    );
  }
  let registryRemoved = 0;
  if (!dryRun && staleRegistryEntries.length > 0) {
    try {
      registryRemoved = pruneRegistryEntries(registryPath, staleRegistryEntries);
    } catch {
      /* registry unreadable/unwritable — leave it */
    }
  }

  if (candidates.some(holdsData)) {
    output.writeln();
    output.writeln(
      '  If a project was renamed or moved, run `monomind memory relink` in its new directory to take its store back.',
    );
    if (kept.length > 0) {
      output.writeln(
        `  Keeping ${kept.length} store(s) that hold data. To delete them: monomind cleanup --data --force --purge-data`,
      );
    }
  }

  const found = orphans.map((o) => o.item);
  const data = {
    found,
    kept: kept.map((k) => ({ ...k.item, ...k.held })),
    staleRegistryEntries,
    dryRun,
  };
  const total = found.length + staleRegistryEntries.length;
  output.writeln();
  if (dryRun) {
    output.writeln(
      output.dim(
        `  ${total} item(s): ${found.length} project-data item(s), ${staleRegistryEntries.length} registry entry(ies). This was a dry run. Use --force to delete.`,
      ),
    );
    return { success: true, message: `Dry run: ${total} orphaned item(s) found`, data };
  }
  output.writeln(
    `  Removed ${removed} project-data item(s), pruned ${registryRemoved} registry entry(ies)`,
  );
  return {
    success: true,
    message: `Removed ${removed + registryRemoved} orphaned item(s)`,
    data: { ...data, removedCount: removed, registryRemovedCount: registryRemoved },
  };
}
