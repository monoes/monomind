import type Database from 'better-sqlite3';
import { rowToNode } from '../storage/node-store.js';
import type { MonographNode } from '../types.js';
import { resolveNode, type SymbolCandidate } from './resolve-node.js';
import { placeRank, productionFirst } from './symbol-ref.js';

export interface NeighborEntry {
  node: MonographNode;
  relation: string;
  confidence: string;
  confidenceScore: number;
  direction: 'outbound' | 'inbound';
}

/** A node a name could have referred to — enough to re-query unambiguously. */
export type NeighborCandidate = SymbolCandidate;

export interface MonographNeighborsResult {
  node: MonographNode | null;
  neighbors: NeighborEntry[];
  /** True when `name` matched several nodes and nothing narrowed it to one. */
  ambiguous: boolean;
  /** Populated when ambiguous — re-query with `nodeId` or `filePath`. */
  candidates: NeighborCandidate[];
  /** Neighbors matching the query before `limit` was applied. */
  totalNeighbors: number;
  /** Edges of each direction matching the filters, whether or not it was asked for. */
  outboundTotal: number;
  inboundTotal: number;
  /** True when `totalNeighbors` exceeds the returned `neighbors`. */
  truncated: boolean;
  /** The cap that was applied per direction. */
  limit: number;
}

export interface MonographNeighborsInput {
  /** Canonical node id — the unambiguous way to address a node. */
  nodeId?: string;
  /** Symbol name; may match several nodes. */
  name?: string;
  /** Narrows an ambiguous `name` — exact file path or a trailing fragment of one. */
  filePath?: string;
  relationFilter?: string;
  includeInbound?: boolean;
  /** Max neighbors per direction (default 50, hard cap 500). */
  limit?: number;
  /** Neighbors to skip in each direction, in listing order. */
  offset?: number;
  /** Keep only neighbors whose file path contains this. */
  pathFilter?: string;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

// ── Shared edge query helper ──────────────────────────────────────────────────

/** Listing order within production and test code: uses of the symbol before structure. */
const RELATION_ORDER = ['CALLS', 'REFERENCES', 'EXTENDS', 'IMPLEMENTS', 'IMPORTS', 'RE_EXPORTS'];

/** A call matched by name only. */
const isGuess = (entry: NeighborEntry): number =>
  Number(entry.relation === 'CALLS' && entry.confidence === 'AMBIGUOUS');

const relationRank = (entry: NeighborEntry): number => {
  const at = RELATION_ORDER.indexOf(entry.relation);
  return at < 0 ? RELATION_ORDER.length : at;
};

/** Resolved before guessed, production before tests and documents, then by relation. */
const listingOrder = (a: NeighborEntry, b: NeighborEntry): number =>
  isGuess(a) - isGuess(b) ||
  placeRank(a.node) - placeRank(b.node) ||
  relationRank(a) - relationRank(b) ||
  productionFirst(a.node, b.node);

/** Every edge of one direction, in listing order. */
function queryEdges(
  db: Database.Database,
  nodeId: string,
  direction: 'outbound' | 'inbound',
  { relationFilter, pathFilter }: MonographNeighborsInput,
): NeighborEntry[] {
  // outbound: source_id = nodeId → join target_id
  // inbound:  target_id = nodeId → join source_id
  const [idCol, joinCol] =
    direction === 'outbound' ? ['source_id', 'target_id'] : ['target_id', 'source_id'];

  const sql = `SELECT n.*, e.relation, e.confidence, e.confidence_score FROM nodes n
    JOIN edges e ON n.id = e.${joinCol} WHERE e.${idCol} = ?
    ${relationFilter ? 'AND e.relation = ?' : ''}`;

  const params = relationFilter ? [nodeId, relationFilter] : [nodeId];
  const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];

  return rows
    .map((row) => ({
      node: rowToNode(row),
      relation: row.relation as string,
      confidence: row.confidence as string,
      confidenceScore: (row.confidence_score as number) ?? 1,
      direction,
    }))
    .filter((entry) => !pathFilter || entry.node.filePath?.includes(pathFilter))
    .sort(listingOrder);
}

// ── Implementation ────────────────────────────────────────────────────────────

function emptyResult(
  limit: number,
  candidates: NeighborCandidate[] = [],
): MonographNeighborsResult {
  return {
    node: null,
    neighbors: [],
    ambiguous: candidates.length > 1,
    candidates,
    totalNeighbors: 0,
    outboundTotal: 0,
    inboundTotal: 0,
    truncated: false,
    limit,
  };
}

export function getMonographNeighbors(
  db: Database.Database,
  input: MonographNeighborsInput,
): MonographNeighborsResult {
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);

  // A confident answer about the wrong node is worse than asking which one.
  const resolved = resolveNode(db, input);
  if (!resolved.row) return emptyResult(limit, resolved.candidates);

  const node = rowToNode(resolved.row);
  const offset = Math.max(input.offset ?? 0, 0);
  const outbound = queryEdges(db, node.id, 'outbound', input);
  const inbound = queryEdges(db, node.id, 'inbound', input);
  const neighbors: NeighborEntry[] = [
    ...outbound.slice(offset, offset + limit),
    ...(input.includeInbound ? inbound.slice(offset, offset + limit) : []),
  ];

  const totalNeighbors = outbound.length + (input.includeInbound ? inbound.length : 0);

  return {
    node,
    neighbors,
    ambiguous: false,
    candidates: [],
    totalNeighbors,
    outboundTotal: outbound.length,
    inboundTotal: inbound.length,
    truncated: totalNeighbors > neighbors.length,
    limit,
  };
}
