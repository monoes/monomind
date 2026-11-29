// The most connected nodes of the graph, as rankings show them (#884).

import { isTestPath } from '../health/hotspot-utils.js';
import { SYMBOL_NODE_LABELS } from '../types.js';
import { NOT_ANONYMOUS_CLOSURE_SQL } from './anonymous-closure.js';
import type { MonographDb } from './db.js';

export interface GodNodeRow {
  id: string;
  label: string;
  name: string;
  filePath: string | null;
  startLine: number | null;
  degree: number;
  inDegree: number;
  outDegree: number;
}

/**
 * Code symbols by number of edges, most first. Processes, documents, headings,
 * anonymous closures and test code are never ranked; `includeFiles` also ranks
 * File nodes.
 */
export function queryGodNodes(
  db: MonographDb,
  limit: number,
  options: { includeFiles?: boolean } = {},
): GodNodeRow[] {
  const labels: string[] = [...SYMBOL_NODE_LABELS, ...(options.includeFiles ? ['File'] : [])];
  const statement = db.prepare(`
    SELECT n.id, n.label, n.name, n.file_path AS filePath, n.start_line AS startLine,
           SUM(d.inCount) + SUM(d.outCount) AS degree,
           SUM(d.inCount) AS inDegree, SUM(d.outCount) AS outDegree
    FROM (
      SELECT target_id AS node_id, COUNT(*) AS inCount, 0 AS outCount FROM edges GROUP BY target_id
      UNION ALL
      SELECT source_id AS node_id, 0 AS inCount, COUNT(*) AS outCount FROM edges GROUP BY source_id
    ) d
    JOIN nodes n ON n.id = d.node_id
    WHERE n.label IN (${labels.map(() => '?').join(',')}) AND ${NOT_ANONYMOUS_CLOSURE_SQL}
    GROUP BY n.id
    ORDER BY degree DESC, n.id
  `);

  const ranked: GodNodeRow[] = [];
  for (const row of statement.iterate(...labels) as IterableIterator<GodNodeRow>) {
    if (ranked.length >= limit) break;
    // With a leading slash, a `tests/` directory at the repository root counts too.
    if (row.filePath && isTestPath(`/${row.filePath}`)) continue;
    ranked.push(row);
  }
  return ranked;
}
