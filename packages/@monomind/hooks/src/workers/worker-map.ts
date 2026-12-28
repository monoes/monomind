/**
 * Codebase map worker factory.
 * Ported from the deleted CLI worker-daemon (runMapWorker) so the
 * .monomind/metrics/codebase-map.json consumers (route-handler.cjs,
 * statusline, doctor) keep working without a daemon process.
 *
 * Output schema (unchanged): { timestamp, structure, scannedAt, graph?,
 * topFiles?: [{ ref, degree }], graphStaleness?: { commitsBehind } }
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { monomindDir } from '../setup-dir.js';
import type { WorkerHandler, WorkerResult } from './worker-manager.js';

export function createMapWorker(projectRoot: string): WorkerHandler {
  return async (): Promise<WorkerResult> => {
    const startTime = Date.now();
    const metricsDir = path.join(monomindDir(projectRoot), 'metrics');
    const metricsFile = path.join(metricsDir, 'codebase-map.json');

    if (!fs.existsSync(metricsDir)) {
      fs.mkdirSync(metricsDir, { recursive: true });
    }

    const map: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      structure: {
        hasPackageJson: fs.existsSync(path.join(projectRoot, 'package.json')),
        hasTsConfig: fs.existsSync(path.join(projectRoot, 'tsconfig.json')),
        hasClaudeConfig: fs.existsSync(path.join(projectRoot, '.claude')),
        hasMonomind: fs.existsSync(monomindDir(projectRoot)),
      },
      scannedAt: Date.now(),
    };

    // Enrich with monograph graph stats for LLM context injection.
    // @monoes/monograph is not a dependency of this package — resolve it
    // dynamically (works when hoisted to the repo root) and silently skip
    // on any error.
    try {
      const monographSpec = '@monoes/monograph';
      const { openDb, closeDb, countNodes, countEdges } = await import(monographSpec);
      const dbPath = path.join(monomindDir(projectRoot), 'monograph.db');
      if (fs.existsSync(dbPath)) {
        const db = openDb(dbPath);
        try {
          map.graph = {
            nodes: countNodes(db),
            edges: countEdges(db),
          };

          // Top 3 god nodes (high degree internal symbols) using UNION ALL to avoid
          // the out-degree x in-degree Cartesian join on edges.
          const excluded = ['File', 'Folder', 'Community', 'Concept'];
          const rows = db
            .prepare(`
            WITH degrees AS (
              SELECT node_id, COUNT(*) AS degree
              FROM (
                SELECT source_id AS node_id FROM edges
                UNION ALL
                SELECT target_id AS node_id FROM edges
              )
              GROUP BY node_id
            )
            SELECT n.name, n.file_path, n.start_line, d.degree
            FROM degrees d
            JOIN nodes n ON n.id = d.node_id
            WHERE n.label NOT IN (${excluded.map(() => '?').join(',')})
            ORDER BY d.degree DESC, n.id ASC
            LIMIT 3
          `)
            .all(...excluded) as Array<{
            name: string;
            file_path?: string;
            start_line?: number;
            degree: number;
          }>;

          if (rows.length > 0) {
            map.topFiles = rows.map((r) => ({
              ref: r.file_path
                ? r.start_line != null
                  ? `${r.file_path}:${r.start_line}`
                  : r.file_path
                : r.name,
              degree: r.degree,
            }));
          }

          // Index staleness via git — same approach as monograph_health tool
          try {
            const { execFileSync } = await import('node:child_process');
            const lastHash = (
              db
                .prepare("SELECT value FROM index_meta WHERE key = 'last_commit_hash' LIMIT 1")
                .get() as { value?: string } | undefined
            )?.value;
            if (lastHash) {
              // SEC-1: gate the DB-sourced hash before use. Same regex as
              // monograph staleness sites; drop silently on mismatch (the
              // `monograph.db` is build-time output, but a poisoned clone
              // could ship a row with shell metacharacters — never interpolate
              // raw).
              if (!/^[0-9a-f]{7,40}$/i.test(lastHash)) {
                if (process.env.MONOMIND_DEBUG) {
                  console.warn(
                    `[worker-map] skipping staleness: invalid last_commit_hash ${JSON.stringify(lastHash)}`,
                  );
                }
              } else {
                // execFileSync bypasses the shell entirely — no $() / `` / ${}
                // expansion regardless of what projectRoot or lastHash contain.
                const countOut = execFileSync(
                  'git',
                  ['-C', projectRoot, 'rev-list', '--count', `${lastHash}..HEAD`],
                  { timeout: 5000 },
                )
                  .toString()
                  .trim();
                const commitsBehind = parseInt(countOut, 10);
                if (!Number.isNaN(commitsBehind)) {
                  map.graphStaleness = { commitsBehind };
                }
              }
            }
          } catch {
            /* git unavailable — skip staleness */
          }
        } finally {
          closeDb(db);
        }
      }
    } catch {
      /* monograph unavailable — skip graph enrichment */
    }

    // Atomic write: tmp + rename, so readers never see a partial file.
    const tmp = `${metricsFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
    fs.renameSync(tmp, metricsFile);

    return {
      worker: 'map',
      success: true,
      duration: Date.now() - startTime,
      timestamp: new Date(),
      data: map,
    };
  };
}
