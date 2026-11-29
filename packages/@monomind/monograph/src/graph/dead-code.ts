import type { MonographDb } from '../storage/db.js';

/**
 * Detect dead code: exported top-level functions with zero inbound references.
 *
 * Limited to Function nodes only — the graph tracks CALLS edges for functions
 * but has near-zero coverage for Interface/TypeAlias/Class usage.
 *
 * Filters:
 * - Only top-level functions (File CONTAINS node) — skips nested closures
 * - Only exported — private locals are internal by design
 * - Skips entry-point, test, dist, and node_modules paths
 * - Requires zero inbound CALLS, IMPORTS, REFERENCES, and RE_EXPORTS edges
 * - Not in a file another file re-exports, through an actual RE_EXPORTS edge to
 *   that file's File node (not merely sharing a name with something an index.ts
 *   happens to also define)
 * - Not in a file another file imports with `import()`: which of its exports are
 *   used is not known
 *
 * Known gap: an `import()` behind a static import of the same file, or of a
 * computed path, leaves no edge saying so. `analyzeDeadCode` reads the sources
 * for the former and marks names mentioned elsewhere as low confidence.
 */
export function detectDeadCode(db: MonographDb): string[] {
  return detectDeadCodeNodes(db).map((n) => n.id);
}

// ---------------------------------------------------------------------------

export interface DeadCodeNode {
  id: string;
  name: string;
  filePath: string | null;
  startLine: number | null;
  endLine?: number | null;
  label: string;
}

export function detectDeadCodeNodes(db: MonographDb): DeadCodeNode[] {
  // monolean: only Function — graph lacks edges for Interface/TypeAlias/Class usage
  const rows = db
    .prepare(
      `SELECT n.id, n.name, n.file_path, n.start_line, n.end_line, n.label
       FROM nodes n
       WHERE n.is_exported = 1
         AND n.label = 'Function'
         AND n.file_path IS NOT NULL
         AND n.file_path NOT LIKE '%/dist/%'
         AND n.file_path NOT LIKE '%node_modules%'
         AND n.file_path NOT LIKE '%__tests__%'
         AND n.file_path NOT LIKE '%.test.%'
         AND n.file_path NOT LIKE '%.spec.%'
         AND n.file_path NOT LIKE '%/index.%'
         AND n.file_path NOT LIKE 'bin/%'
         AND n.file_path NOT LIKE '%/cli.ts'
         AND n.file_path NOT LIKE '%/main.ts'
         -- top-level only: parent is a File node
         AND EXISTS (
           SELECT 1 FROM edges e
           JOIN nodes p ON e.source_id = p.id
           WHERE e.target_id = n.id AND e.relation = 'CONTAINS' AND p.label = 'File'
         )
         -- no inbound usage edges of any kind
         AND NOT EXISTS (
           SELECT 1 FROM edges e
           WHERE e.target_id = n.id
             AND e.relation IN ('CALLS', 'IMPORTS', 'REFERENCES', 'RE_EXPORTS')
         )
         -- its file is neither re-exported nor dynamically imported
         AND n.file_path NOT IN (
           SELECT target.file_path FROM edges e
           JOIN nodes target ON target.id = e.target_id AND target.label = 'File'
           JOIN nodes source ON source.id = e.source_id
           WHERE (e.relation = 'RE_EXPORTS'
                  OR (e.relation = 'IMPORTS' AND e.reason = 'dynamic import'))
             AND target.file_path IS NOT NULL
             AND source.file_path NOT LIKE '%/dist/%'
             AND source.file_path NOT LIKE '%node_modules%'
         )
       ORDER BY n.file_path, n.start_line`,
    )
    .all() as {
    id: string;
    name: string;
    file_path: string | null;
    start_line: number | null;
    end_line: number | null;
    label: string;
  }[];

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    filePath: r.file_path,
    startLine: r.start_line,
    endLine: r.end_line,
    label: r.label,
  }));
}

/**
 * Format dead-code nodes as structured text for LLM consumption.
 * Each entry includes a file:line navigation hint where available.
 *
 * @param nodes - Result from detectDeadCodeNodes()
 * @returns Multi-line string suitable for injection into LLM context
 */
export function formatDeadCode(nodes: DeadCodeNode[]): string {
  if (nodes.length === 0) {
    return 'Dead code: none detected.';
  }

  const lines: string[] = [
    `Dead code candidates: ${nodes.length} exported function${nodes.length === 1 ? '' : 's'} with no graph references`,
    '(Candidates only — verify with grep before removing)',
    '',
  ];

  for (const node of nodes) {
    const loc =
      node.filePath != null
        ? node.startLine != null
          ? `${node.filePath}:${node.startLine}`
          : node.filePath
        : '(unknown location)';
    lines.push(`  [${node.label}] ${node.name} — ${loc}`);
  }

  return lines.join('\n');
}
