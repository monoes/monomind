import { basename, extname } from 'node:path';
import type Database from 'better-sqlite3';
import { insertEdges, resolvedEdgeSql } from '../../storage/edge-store.js';
import { insertNodes } from '../../storage/node-store.js';
import type { MonographEdge, MonographNode } from '../../types.js';
import { makeId, toNormLabel } from '../../types.js';
import type { PipelinePhase } from '../types.js';

// ── Output types ──────────────────────────────────────────────────────────────

export interface ProcessDef {
  id: string;
  name: string;
  filePath: string;
  entryNodeId: string;
  stepCount: number;
}

export interface ProcessesOutput {
  processResult: {
    processes: ProcessDef[];
    memberships: Map<string, string>; // nodeId → processId
    stats: { totalProcesses: number; totalSteps: number };
  };
}

// ── Entry-point file names that boost score ───────────────────────────────────

const ENTRY_FILENAMES = new Set(['index', 'main', 'cli', 'server', 'app', 'cmd']);

// ── BFS call-chain traversal ──────────────────────────────────────────────────

function bfsCallChain(startNodeId: string, db: Database.Database, maxDepth = 8): Set<string> {
  const visited = new Set<string>([startNodeId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: startNodeId, depth: 0 }];

  const calleesStmt = db.prepare(`
    SELECT target_id FROM edges WHERE source_id = ? AND +relation = 'CALLS' AND ${resolvedEdgeSql()}
  `);

  while (queue.length > 0) {
    const item = queue.shift()!;
    if (item.depth >= maxDepth) continue;

    const callees = calleesStmt.all(item.id) as Array<{ target_id: string }>;
    for (const { target_id } of callees) {
      if (!visited.has(target_id)) {
        visited.add(target_id);
        queue.push({ id: target_id, depth: item.depth + 1 });
      }
    }
  }

  return visited;
}

// ── Entry-point scoring ───────────────────────────────────────────────────────

interface ScoredNode {
  id: string;
  name: string;
  filePath: string;
  language: string;
  score: number;
}

function scoreEntryPoints(db: Database.Database): ScoredNode[] {
  const symbolRows = db
    .prepare(
      `SELECT id, name, file_path, is_exported, language
       FROM nodes
       WHERE label IN ('Function', 'Method', 'Class')`,
    )
    .all() as Array<{
    id: string;
    name: string;
    file_path: string | null;
    is_exported: number;
    language: string | null;
  }>;

  // Preload all three edge-count signals in a single pass instead of 3 per-row queries.
  // LEFT JOIN with FILTER avoids N*3 prepared-stmt round-trips.
  const edgeCounts = db
    .prepare(
      `SELECT
         n.id,
         COUNT(CASE WHEN e.relation = 'CALLS'         THEN 1 END) AS incoming_calls,
         COUNT(CASE WHEN e.relation = 'HANDLES_ROUTE' THEN 1 END) AS route_count,
         COUNT(CASE WHEN e.relation = 'HANDLES_TOOL'  THEN 1 END) AS tool_count
       FROM nodes n
       LEFT JOIN edges e ON e.target_id = n.id AND e.relation IN ('CALLS','HANDLES_ROUTE','HANDLES_TOOL')
         AND ${resolvedEdgeSql('e')}
       WHERE n.label IN ('Function','Method','Class')
       GROUP BY n.id`,
    )
    .all() as Array<{
    id: string;
    incoming_calls: number;
    route_count: number;
    tool_count: number;
  }>;

  const callsMap = new Map<string, number>();
  const routeSet = new Set<string>();
  const toolSet = new Set<string>();
  for (const r of edgeCounts) {
    callsMap.set(r.id, r.incoming_calls);
    if (r.route_count > 0) routeSet.add(r.id);
    if (r.tool_count > 0) toolSet.add(r.id);
  }

  const scored: ScoredNode[] = [];

  for (const row of symbolRows) {
    let score = 0;

    if ((callsMap.get(row.id) ?? 0) === 0) score += 3;

    if (row.is_exported === 1) score += 2;

    if (routeSet.has(row.id)) score += 4;

    if (toolSet.has(row.id)) score += 4;

    const filePath = row.file_path ?? '';
    const filename = basename(filePath, extname(filePath)).toLowerCase();
    if (ENTRY_FILENAMES.has(filename)) score += 2;

    if (score >= 3) {
      scored.push({
        id: row.id,
        name: row.name,
        filePath: filePath,
        language: row.language ?? 'unknown',
        score,
      });
    }
  }

  // Best first; equal scores by id, so that the cap does not depend on row order.
  return scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

// ── Phase ─────────────────────────────────────────────────────────────────────

export const processesPhase: PipelinePhase<ProcessesOutput> = {
  name: 'processes',
  // agent-registry: its nodes count towards the number of processes.
  deps: ['communities', 'routes', 'tools', 'structure', 'agent-registry'],
  async execute(ctx, _deps) {
    if (!ctx.db) {
      return {
        processResult: {
          processes: [],
          memberships: new Map(),
          stats: { totalProcesses: 0, totalSteps: 0 },
        },
      };
    }

    const db = ctx.db;

    // Process rows are derived from the current call graph; clear the previous run's
    // so processes whose entry or steps no longer exist stop being served.
    db.transaction(() => {
      db.prepare(
        `DELETE FROM edges WHERE source_id IN (SELECT id FROM nodes WHERE label = 'Process')
            OR target_id IN (SELECT id FROM nodes WHERE label = 'Process')`,
      ).run();
      db.prepare(`DELETE FROM nodes WHERE label = 'Process'`).run();
    })();

    // Determine how many processes to create based on symbol count
    const symbolCountRow = db
      .prepare(
        `SELECT COUNT(*) as cnt FROM nodes WHERE label NOT IN ('File', 'Folder', 'Community', 'Process', 'Document')`,
      )
      .get() as { cnt: number };
    const symbolCount = symbolCountRow.cnt;
    const maxProcesses = Math.max(20, Math.min(300, Math.ceil(symbolCount / 10)));

    // Score and collect candidate entry points
    const candidates = scoreEntryPoints(db);
    const limitedCandidates = candidates.slice(0, maxProcesses);

    const processNodes: MonographNode[] = [];
    const processEdges: MonographEdge[] = [];
    const processDefs: ProcessDef[] = [];
    const memberships = new Map<string, string>();
    let totalSteps = 0;

    // Track which nodes are already claimed as an entry point of a process
    // to avoid creating duplicate processes for the same entry node
    const claimedEntries = new Set<string>();

    for (const entry of limitedCandidates) {
      if (claimedEntries.has(entry.id)) continue;
      claimedEntries.add(entry.id);

      const processNodeId = makeId('process', entry.id);
      const stepNodeIds = bfsCallChain(entry.id, db);

      const processNode: MonographNode = {
        id: processNodeId,
        label: 'Process',
        name: entry.name,
        normLabel: toNormLabel(entry.name),
        filePath: entry.filePath,
        language: entry.language,
        startLine: 0,
        endLine: 0,
        isExported: false,
        properties: { stepCount: stepNodeIds.size },
      };
      processNodes.push(processNode);

      // ENTRY_POINT_OF: entry symbol → process
      processEdges.push({
        id: makeId(entry.id, processNodeId, 'entry_point_of'),
        sourceId: entry.id,
        targetId: processNodeId,
        relation: 'ENTRY_POINT_OF',
        confidence: 'EXTRACTED',
        confidenceScore: 0.9,
      });

      // STEP_IN_PROCESS: process → each step symbol (including entry)
      for (const stepNodeId of stepNodeIds) {
        processEdges.push({
          id: makeId(processNodeId, stepNodeId, 'step_in_process'),
          sourceId: processNodeId,
          targetId: stepNodeId,
          relation: 'STEP_IN_PROCESS',
          confidence: 'EXTRACTED',
          confidenceScore: 0.85,
        });
        memberships.set(stepNodeId, processNodeId);
      }

      totalSteps += stepNodeIds.size;

      processDefs.push({
        id: processNodeId,
        name: entry.name,
        filePath: entry.filePath,
        entryNodeId: entry.id,
        stepCount: stepNodeIds.size,
      });
    }

    insertNodes(db, processNodes);
    insertEdges(db, processEdges);

    return {
      processResult: {
        processes: processDefs,
        memberships,
        stats: {
          totalProcesses: processDefs.length,
          totalSteps,
        },
      },
    };
  },
};
