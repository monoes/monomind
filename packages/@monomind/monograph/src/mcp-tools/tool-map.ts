import type Database from 'better-sqlite3';
import { type InlineHandlerSpan, inlineHandlerOf, isTestDeclaration } from './declaration.js';

const MAX_TOOLS = 100;

// ── Output types ───────────────────────────────────────────────────────────────

export interface ToolEntry {
  id: string;
  name: string;
  description: string | null;
  filePath: string | null;
  /** Line of the declaration in `filePath`. */
  line: number | null;
  handlerName: string | null;
  handlerFile: string | null;
  handlerLine: number | null;
  /** Why the handler is the one named, when the declaration does not name it. */
  handlerNote: string | null;
  /** The handler is a function written in the declaration: no symbol, calls inside it not traced to it. */
  inlineHandler: InlineHandlerSpan | null;
}

// ── Implementation ─────────────────────────────────────────────────────────────

export function getToolMap(
  db: Database.Database,
  options?: { tool?: string; includeTests?: boolean },
): ToolEntry[] {
  const toolFilter = options?.tool ?? null;

  const rows = db
    .prepare(
      `SELECT t.id, t.name, t.properties, t.file_path, t.start_line,
              h.name as handler_name, h.file_path as handler_file, h.start_line as handler_line, e.reason as handler_reason
       FROM nodes t
       LEFT JOIN edges e ON e.source_id = t.id AND e.relation = 'HANDLES_TOOL'
       LEFT JOIN nodes h ON h.id = e.target_id
       WHERE t.label = 'Tool'
       AND (? IS NULL OR t.name LIKE '%' || ? || '%')
       ORDER BY t.name`,
    )
    .all(toolFilter, toolFilter) as Array<{
    id: string;
    name: string;
    properties: string | null;
    file_path: string | null;
    start_line: number | null;
    handler_name: string | null;
    handler_file: string | null;
    handler_line: number | null;
    handler_reason: string | null;
  }>;

  const listed = options?.includeTests
    ? rows
    : rows.filter((row) => !isTestDeclaration(row.file_path));

  return listed.slice(0, MAX_TOOLS).map((row) => {
    let description: string | null = null;
    if (row.properties) {
      try {
        const props = JSON.parse(row.properties) as Record<string, unknown>;
        description = typeof props.description === 'string' ? props.description : null;
      } catch {
        // ignore malformed JSON
      }
    }

    return {
      id: row.id,
      name: row.name,
      description,
      filePath: row.file_path ?? null,
      line: row.start_line || null,
      handlerName: row.handler_name ?? null,
      handlerFile: row.handler_file ?? null,
      handlerLine: row.handler_line ?? null,
      handlerNote: row.handler_reason ?? null,
      inlineHandler: row.handler_name ? null : inlineHandlerOf(row.properties),
    };
  });
}
