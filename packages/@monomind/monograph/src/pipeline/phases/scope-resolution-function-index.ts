import type { PipelineContext } from '../types.js';

// Split out of scope-resolution.ts (file-size sweep). Pure move: no behaviour change.

// ── Function index ───────────────────────────────────────────────────────────

export function buildFunctionIndex(ctx: PipelineContext): {
  byFilePath: Map<string, Map<string, string[]>>;
} {
  const byFilePath = new Map<string, Map<string, string[]>>();

  if (!ctx.db) return { byFilePath };

  const rows = ctx.db
    .prepare(
      `SELECT id, name, file_path FROM nodes WHERE label IN ('Function', 'Method', 'Constructor', 'Class') AND file_path IS NOT NULL`,
    )
    .all() as { id: string; name: string; file_path: string }[];

  for (const row of rows) {
    let fileMap = byFilePath.get(row.file_path);
    if (!fileMap) {
      fileMap = new Map();
      byFilePath.set(row.file_path, fileMap);
    }
    let ids = fileMap.get(row.name);
    if (!ids) {
      ids = [];
      fileMap.set(row.name, ids);
    }
    ids.push(row.id);
  }

  return { byFilePath };
}

/** File → interface name → the ids of the interfaces declared under it. */
export function buildInterfaceIndex(ctx: PipelineContext): Map<string, Map<string, string[]>> {
  const byFile = new Map<string, Map<string, string[]>>();
  if (!ctx.db) return byFile;
  const rows = ctx.db
    .prepare(
      `SELECT id, name, file_path FROM nodes WHERE label = 'Interface' AND file_path IS NOT NULL`,
    )
    .all() as { id: string; name: string; file_path: string }[];
  for (const row of rows) {
    let names = byFile.get(row.file_path);
    if (!names) {
      names = new Map<string, string[]>();
      byFile.set(row.file_path, names);
    }
    let ids = names.get(row.name);
    if (!ids) {
      ids = [];
      names.set(row.name, ids);
    }
    ids.push(row.id);
  }
  return byFile;
}

/** The methods each class or interface declares: its node id → method name → method node id. */
export function buildClassMembers(ctx: PipelineContext): Map<string, Map<string, string>> {
  const members = new Map<string, Map<string, string>>();
  if (!ctx.db) return members;
  const rows = ctx.db
    .prepare(
      `SELECT e.source_id AS owner, n.name, n.id FROM edges e
        JOIN nodes c ON c.id = e.source_id AND c.label IN ('Class', 'Interface')
        JOIN nodes n ON n.id = e.target_id AND n.label IN ('Method', 'Constructor', 'Function')
        WHERE e.relation = 'CONTAINS'`,
    )
    .all() as { owner: string; name: string; id: string }[];
  for (const row of rows) {
    let methods = members.get(row.owner);
    if (!methods) {
      methods = new Map();
      members.set(row.owner, methods);
    }
    methods.set(row.name, row.id);
  }
  return members;
}

/** A callable node with a known line range, used to attribute a call to its caller. */
export interface EnclosingSymbol {
  id: string;
  startLine: number;
  endLine: number;
}

/**
 * Line ranges of every callable, grouped by file, innermost-first.
 *
 * Call edges are attributed to the enclosing function rather than the file.
 * Attributing them to the file makes a function appear "used" by its own file
 * purely because it is declared there, which silently disabled dead-export
 * detection: `detectDeadCodeNodes` rejects any candidate with an inbound CALLS
 * edge, and that self-edge always existed.
 */
export function buildEnclosingIndex(ctx: PipelineContext): Map<string, EnclosingSymbol[]> {
  const byFile = new Map<string, EnclosingSymbol[]>();
  if (!ctx.db) return byFile;

  const rows = ctx.db
    .prepare(
      `SELECT id, file_path, start_line, end_line FROM nodes
        WHERE label IN ('Function', 'Method', 'Constructor')
          AND file_path IS NOT NULL AND start_line IS NOT NULL AND end_line IS NOT NULL`,
    )
    .all() as { id: string; file_path: string; start_line: number; end_line: number }[];

  for (const row of rows) {
    let list = byFile.get(row.file_path);
    if (!list) {
      list = [];
      byFile.set(row.file_path, list);
    }
    list.push({ id: row.id, startLine: row.start_line, endLine: row.end_line });
  }

  // Narrowest range first, so the first containing match is the innermost
  // scope — a call inside a closure belongs to the closure, not the function
  // that happens to wrap it.
  for (const list of byFile.values()) {
    list.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine));
  }

  return byFile;
}

/** Line-start offsets, for turning a match offset into a 1-based line number. */
export function buildLineOffsets(source: string): number[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) offsets.push(i + 1);
  }
  return offsets;
}

export function lineAtOffset(lineOffsets: number[], offset: number): number {
  let lo = 0,
    hi = lineOffsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineOffsets[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const exactSpanCache = new WeakMap<EnclosingSymbol[], Map<string, string>>();

function exactSpanIndex(enclosing: EnclosingSymbol[]): Map<string, string> {
  let map = exactSpanCache.get(enclosing);
  if (!map) {
    map = new Map();
    for (const s of enclosing) {
      const key = `${s.startLine}:${s.endLine}`;
      if (!map.has(key)) map.set(key, s.id);
    }
    exactSpanCache.set(enclosing, map);
  }
  return map;
}

/**
 * The innermost callable containing `offset`, or null when the call sits at
 * module top level — which is genuinely file-scoped, so the file node stays
 * the correct source for those. `within`, from the syntax tree, names it
 * exactly where lines cannot: `f(); const g = () => 1;` calls `f` outside `g`.
 */
export function findEnclosingSymbolId(
  enclosing: EnclosingSymbol[] | undefined,
  lineOffsets: number[],
  offset: number | undefined,
  within?: [number, number] | null,
): string | null {
  if (!enclosing || enclosing.length === 0 || offset === undefined || within === null) return null;
  if (within) {
    const exactId = exactSpanIndex(enclosing).get(`${within[0]}:${within[1]}`);
    if (exactId) return exactId;
  }
  const line = lineAtOffset(lineOffsets, offset);
  for (const sym of enclosing) {
    if (line >= sym.startLine && line <= sym.endLine) return sym.id;
  }
  return null;
}
