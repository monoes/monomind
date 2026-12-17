import type Database from 'better-sqlite3';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { rowToNode } from '../storage/node-store.js';
import type { MonographNode } from '../types.js';
import { type InlineHandlerSpan, inlineHandlerOf, isTestDeclaration } from './declaration.js';

// ── Output types ───────────────────────────────────────────────────────────────

export interface MonographApiImpactResult {
  route: {
    method: string;
    path: string;
    nodeId: string;
    /** Where the route is declared. */
    filePath: string | null;
    line: number | null;
  } | null;
  handler: MonographNode | null;
  /** Why the handler is the one named, when the declaration does not name it. */
  handlerNote: string | null;
  /** The handler is a function written in the route's declaration: no symbol, so no callees. */
  inlineHandler: InlineHandlerSpan | null;
  callees: Array<{ depth: number; node: MonographNode }>;
  affectedProcesses: Array<{ id: string; name: string }>;
  riskScore: number;
}

// ── Forward BFS on CALLS edges ─────────────────────────────────────────────────

function forwardBfs(
  startId: string,
  db: Database.Database,
  maxDepth: number,
): Array<{ depth: number; nodeId: string }> {
  const visited = new Map<string, number>([[startId, 0]]);
  const queue: Array<{ id: string; depth: number }> = [{ id: startId, depth: 0 }];
  const result: Array<{ depth: number; nodeId: string }> = [];

  const stmt = db.prepare(
    `SELECT target_id FROM edges WHERE source_id = ? AND +relation = 'CALLS' AND ${resolvedEdgeSql()}`,
  );

  while (queue.length > 0) {
    const { id, depth } = queue.shift()!;
    if (depth >= maxDepth) continue;

    const callees = stmt.all(id) as Array<{ target_id: string }>;
    for (const { target_id } of callees) {
      if (!visited.has(target_id)) {
        visited.set(target_id, depth + 1);
        result.push({ depth: depth + 1, nodeId: target_id });
        queue.push({ id: target_id, depth: depth + 1 });
      }
    }
  }

  return result;
}

// ── Implementation ─────────────────────────────────────────────────────────────

export function getMonographApiImpact(
  db: Database.Database,
  input: { routePath: string; method?: string; includeTests?: boolean },
): MonographApiImpactResult {
  const MAX_DEPTH = 5;

  // 1. Find the Route node matching routePath
  const likePattern = `%${input.routePath}%`;
  let routeRows = db
    .prepare(
      "SELECT * FROM nodes WHERE label = 'Route' AND name LIKE ? ORDER BY file_path, start_line",
    )
    .all(likePattern) as Record<string, unknown>[];
  if (!input.includeTests) {
    routeRows = routeRows.filter((row) => !isTestDeclaration(row.file_path));
  }

  // If method provided, narrow down by method prefix
  if (input.method && routeRows.length > 0) {
    const methodUpper = input.method.toUpperCase();
    const filtered = routeRows.filter((row) => {
      const name = row.name as string;
      return name.startsWith(`${methodUpper} `);
    });
    // Only apply filter if it returns results; otherwise keep all matches
    if (filtered.length > 0) {
      routeRows = filtered;
    }
  }

  if (routeRows.length === 0) {
    return {
      route: null,
      handler: null,
      handlerNote: null,
      inlineHandler: null,
      callees: [],
      affectedProcesses: [],
      riskScore: 0,
    };
  }

  const routeRow = routeRows[0];
  const routeNodeId = routeRow.id as string;
  const routeName = routeRow.name as string;

  // Parse method and path from name (format: "METHOD /path")
  const spaceIdx = routeName.indexOf(' ');
  const method = spaceIdx >= 0 ? routeName.slice(0, spaceIdx) : 'ANY';
  const path = spaceIdx >= 0 ? routeName.slice(spaceIdx + 1) : routeName;

  const route = {
    method,
    path,
    nodeId: routeNodeId,
    filePath: (routeRow.file_path as string | null) ?? null,
    line: (routeRow.start_line as number | null) || null,
  };

  // 2. Find handler via HANDLES_ROUTE edge
  const handlerRow = db
    .prepare(
      `SELECT n.*, e.reason AS handler_reason FROM nodes n
       JOIN edges e ON n.id = e.target_id
       WHERE e.source_id = ? AND e.relation = 'HANDLES_ROUTE'
       LIMIT 1`,
    )
    .get(routeNodeId) as Record<string, unknown> | undefined;

  const handler = handlerRow ? rowToNode(handlerRow) : null;

  if (!handler) {
    return {
      route,
      handler: null,
      handlerNote: null,
      inlineHandler: inlineHandlerOf(routeRow.properties),
      callees: [],
      affectedProcesses: [],
      riskScore: Math.log2(2),
    };
  }

  // 3. Forward BFS on CALLS edges from handler
  const bfsResults = forwardBfs(handler.id, db, MAX_DEPTH);

  // 4. Resolve node details for all callees in a single batch query (avoids N+1).
  const callees: Array<{ depth: number; node: MonographNode }> = [];
  if (bfsResults.length > 0) {
    const calleeIds = bfsResults.map((b) => b.nodeId);
    const depthByNodeId = new Map(bfsResults.map((b) => [b.nodeId, b.depth]));
    const placeholders = calleeIds.map(() => '?').join(',');
    const nodeRows = db
      .prepare(`SELECT * FROM nodes WHERE id IN (${placeholders})`)
      .all(...calleeIds) as Record<string, unknown>[];
    for (const nodeRow of nodeRows) {
      const nodeId = nodeRow.id as string;
      const depth = depthByNodeId.get(nodeId) ?? 0;
      callees.push({ depth, node: rowToNode(nodeRow) });
    }
    // Restore BFS order (sort by depth ascending)
    callees.sort((a, b) => a.depth - b.depth);
  }

  // 5. Find processes that include the handler or any callee via STEP_IN_PROCESS
  const allNodeIds = [handler.id, ...bfsResults.map((b) => b.nodeId)];
  const affectedProcesses: Array<{ id: string; name: string }> = [];

  if (allNodeIds.length > 0) {
    const placeholders = allNodeIds.map(() => '?').join(',');
    const processRows = db
      .prepare(
        `SELECT DISTINCT n.id, n.name FROM nodes n
         JOIN edges e ON n.id = e.source_id
         WHERE e.target_id IN (${placeholders}) AND e.relation = 'STEP_IN_PROCESS'`,
      )
      .all(...allNodeIds) as Array<{ id: string; name: string }>;
    affectedProcesses.push(...processRows);
  }

  // 6. Risk score: log2(callees.length + 2) capped at 10
  const riskScore = Math.min(Math.log2(callees.length + 2), 10);

  return {
    route,
    handler,
    handlerNote: (handlerRow?.handler_reason as string | null) ?? null,
    inlineHandler: null,
    callees,
    affectedProcesses,
    riskScore,
  };
}
