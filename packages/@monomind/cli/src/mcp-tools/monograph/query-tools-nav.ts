/**
 * Monograph MCP Tools — monograph_context, monograph_neighbors, monograph_get_node.
 * Extracted from query-tools.ts.
 */

import type {
  MonographContextResult,
  MonographNeighborsInput,
  MonographNeighborsResult,
  MonographNode,
  SymbolRef,
} from '@monoes/monograph';
import { getProjectCwd, type MCPTool } from '../types.js';
import { ambiguityResult, guessedLines, notFoundResult } from './impact-tools-shared.js';
import { sourceRootOf } from './index-location.js';
import {
  excludedByPath,
  fitted,
  matchesPath,
  type PageArgs,
  pageArgs,
  pageProperties,
  rowsFor,
  symbolLine,
} from './listing.js';
import { getDbPath, text } from './shared.js';

type ContextList =
  | 'callers'
  | 'viaCallers'
  | 'valueReferences'
  | 'callees'
  | 'extends'
  | 'implements'
  | 'extendedBy'
  | 'implementedBy'
  | 'typeUsers'
  | 'imports'
  | 'importedBy'
  | 'testedBy'
  | 'fileTests';

/** The lists of `monograph_context`: title, rows by default, whether rows quote a line. */
const CONTEXT_LISTS: [ContextList, string, number, boolean][] = [
  ['extendedBy', 'Extended by', 20, false],
  ['implementedBy', 'Implemented by', 20, false],
  ['extends', 'Extends', 20, false],
  ['implements', 'Implements', 20, false],
  ['callers', 'Callers', 50, true],
  ['viaCallers', 'Callers via a base type or union', 20, true],
  ['valueReferences', 'Passed as a value by (not calls)', 20, true],
  ['typeUsers', 'Used as a type by', 10, true],
  ['callees', 'Callees', 20, true],
  ['imports', 'Imports', 20, false],
  ['importedBy', 'ImportedBy', 20, false],
  ['testedBy', 'Tested by (calls this symbol)', 20, false],
  ['fileTests', 'Tests of its file (imports it)', 20, false],
];

const MAX_LISTED_PROCESSES = 10;

/** `Title (50 of 71, production first):`, plain `Title (3):` when that is all of them. */
function listHeader(title: string, shown: number, total: number, offset: number): string {
  if (shown === total) return `${title} (${total}):`;
  const from = offset ? `, from offset ${offset}` : '';
  return `${title} (${shown} of ${total}${from}, production first):`;
}

// ── monograph_context ─────────────────────────────────────────────────────────

export const monographContextTool: MCPTool = {
  name: 'monograph_context',
  description:
    '360° symbol view: callers, callees, heritage, imports, tests, community, processes; production first, paged. Ambiguous names list candidates.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Name or path:Qualified.Name' },
      nodeId: {
        type: 'string',
        description: 'Node id',
      },
      filePath: {
        type: 'string',
        description: 'File path or suffix, to pick one',
      },
      category: { type: 'string', enum: CONTEXT_LISTS.map(([key]) => key) },
      ...pageProperties,
    },
    required: ['name'],
  },
  handler: async (input) => {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const { getMonographContext, symbolRefs } = await import('@monoes/monograph');
    const db = openDb(getDbPath(), { fileMustExist: true });
    try {
      // Cap name and filePath: forwarded to parameterized SQL via getMonographContext.
      // Very long strings waste memory before the query even executes.
      const MAX_CTX_NAME_LEN = 512;
      const MAX_CTX_PATH_LEN = 4 * 1024;
      const rawCtxName = input.name as string;
      const ctxName =
        typeof rawCtxName === 'string' && rawCtxName.length > MAX_CTX_NAME_LEN
          ? rawCtxName.slice(0, MAX_CTX_NAME_LEN)
          : rawCtxName;
      const rawCtxPath = input.filePath as string | undefined;
      const ctxPath =
        typeof rawCtxPath === 'string' && rawCtxPath.length > MAX_CTX_PATH_LEN
          ? rawCtxPath.slice(0, MAX_CTX_PATH_LEN)
          : rawCtxPath;
      const result = getMonographContext(db, {
        name: ctxName,
        filePath: ctxPath,
        nodeId: input.nodeId as string | undefined,
        // Every row: the lists are filtered and paged here.
        limit: 1_000_000,
      });
      if (result?.ambiguous) return ambiguityResult(ctxName, result.candidates ?? []);
      if (!result?.node) {
        const nodeId = input.nodeId;
        return await notFoundResult(db, { name: ctxName, filePath: ctxPath, nodeId });
      }

      const root = result.node;
      const ref = symbolRefs(db, sourceRootOf(getProjectCwd()));
      const page = pageArgs(input);
      return text(fitted((scale) => renderContext(result, root, ref, page, scale)));
    } finally {
      closeDb(db);
    }
  },
};

function renderContext(
  result: MonographContextResult,
  root: MonographNode,
  ref: (node: MonographNode, mention?: string) => SymbolRef,
  page: PageArgs,
  scale: number,
): string {
  const lines: string[] = [symbolLine(root, ref(root), page), ''];
  const excluded: Array<[number, string]> = [];

  for (const [key, title, fallback, quoted] of CONTEXT_LISTS) {
    if (page.category && page.category !== key) continue;
    const all = result[key] ?? [];
    const nodes = all.filter((node) => matchesPath(page, node.filePath));
    if (all.length === 0 && page.category) lines.push(`No ${key} found for this symbol.`, '');
    if (nodes.length === 0) {
      if (all.length > 0) excluded.push([all.length, key]);
      continue;
    }
    const shown = nodes.slice(page.offset, page.offset + rowsFor(page, fallback, scale));
    lines.push(listHeader(title, shown.length, nodes.length, page.offset));
    for (const node of shown) {
      // A caller is quoted where it names the symbol, a callee where it starts.
      const naming = ['callers', 'viaCallers', 'valueReferences', 'typeUsers'].includes(key);
      const at = ref(node, naming ? root.name : undefined);
      const note = key === 'viaCallers' ? `via ${result.via[node.id]}` : undefined;
      lines.push(`  ${symbolLine(node, at, page, { quote: quoted, note })}`);
    }
    const next = page.offset + shown.length;
    if (next < nodes.length) {
      lines.push(
        `  … ${nodes.length - next} more: category=${key} offset=${next}, or narrow with pathFilter`,
      );
    }
    lines.push('');
  }
  const none = excludedByPath(page, excluded);
  if (none.length > 0) lines.push(...none, '');
  for (const [title, nodes, total] of [
    ['Guessed callers', result.guessedCallers, result.guessedCounts?.callers],
    ['Guessed callees', result.guessedCallees, result.guessedCounts?.callees],
  ] as const) {
    const matching = (nodes ?? []).filter((node) => matchesPath(page, node.filePath));
    const guessed = guessedLines(title, matching, page.pathFilter ? matching.length : total);
    if (guessed.length > 0) lines.push(...guessed.slice(1), '');
  }

  if (result.community != null) {
    const c = result.community;
    lines.push(`Community: #${c.id}${c.label ? ` ${c.label}` : ''}`);
  }
  if (result.inProcesses.length > 0) {
    const names = result.inProcesses.slice(0, MAX_LISTED_PROCESSES).map((p) => p.name);
    const rest = result.inProcesses.length - names.length;
    lines.push(`In processes: ${names.join(', ')}${rest > 0 ? ` (+${rest} more)` : ''}`);
  }

  return lines.join('\n').trim();
}

// ── monograph_neighbors ───────────────────────────────────────────────────────

const NEIGHBOR_ROWS = 30;
/** Relations whose rows quote a source line; the others are structure. */
const QUOTED_RELATIONS = new Set(['CALLS', 'REFERENCES']);

type NeighborFilters = Pick<MonographNeighborsInput, 'relationFilter' | 'pathFilter'>;

/**
 * Why a filtered listing is empty, naming the filter that excluded everything;
 * null when the symbol has no such neighbor at all. `listed` queries with only
 * the filters it is given.
 */
function noNeighbors(
  listed: (filters: NeighborFilters) => MonographNeighborsResult,
  { relationFilter, pathFilter }: NeighborFilters,
): string | null {
  const all = listed({});
  if (all.totalNeighbors === 0) return null;
  const related = relationFilter ? listed({ relationFilter }) : all;
  if (related.totalNeighbors === 0) {
    const present = [...new Set(all.neighbors.map((n) => n.relation))].join(', ');
    return `Neighbors: 0 — relationFilter ${relationFilter} matches none of the ${all.totalNeighbors} neighbors (relations here: ${present})`;
  }
  if (!pathFilter) return null;
  const among = relationFilter ? ` with relationFilter ${relationFilter}` : '';
  return `Neighbors: 0 — pathFilter "${pathFilter}" matches none of the ${related.totalNeighbors} neighbors${among}`;
}

export const monographNeighborsTool: MCPTool = {
  name: 'monograph_neighbors',
  description:
    'Nodes connected to a symbol, in and out, with relations; production first, paged. Several definitions list candidates (pick by nodeId or filePath).',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Name or path:Qualified.Name' },
      nodeId: {
        type: 'string',
        description: 'Node id (preferred when known)',
      },
      filePath: {
        type: 'string',
        description: 'File path, or a trailing part, to pick one',
      },
      relationFilter: {
        type: 'string',
        description: 'e.g. IMPORTS, CALLS',
      },
      includeInbound: { type: 'boolean', description: 'Default true' },
      ...pageProperties,
    },
  },
  handler: async (input) => {
    const { openDb, closeDb, getMonographNeighbors, symbolRefs } = await import(
      '@monoes/monograph'
    );
    const db = openDb(getDbPath(), { fileMustExist: true });
    try {
      const page = pageArgs(input);
      const includeInbound = (input.includeInbound as boolean | undefined) ?? true;
      const query = (scale: number) =>
        getMonographNeighbors(db, {
          name: input.name as string | undefined,
          nodeId: input.nodeId as string | undefined,
          filePath: input.filePath as string | undefined,
          relationFilter: input.relationFilter as string | undefined,
          includeInbound,
          limit: rowsFor(page, NEIGHBOR_ROWS, scale),
          offset: page.offset,
          pathFilter: page.pathFilter,
        });
      const first = query(1);
      const target = (input.nodeId || input.name) as string;
      // Answering confidently about the wrong definition is worse than asking.
      if (first.ambiguous) return ambiguityResult(target, first.candidates);
      const root = first.node;
      if (!root) return await notFoundResult(db, input);

      const ref = symbolRefs(db, sourceRootOf(getProjectCwd()));
      const render = (scale: number): string => {
        const result = scale === 1 ? first : query(scale);
        const { neighbors, outboundTotal, inboundTotal, totalNeighbors } = result;
        const listed = (direction: string) =>
          neighbors.filter((n) => n.direction === direction).length;
        const split = includeInbound
          ? `outbound ${listed('outbound')} of ${outboundTotal}, inbound ${listed('inbound')} of ${inboundTotal}`
          : 'outbound only';
        let summary = result.truncated
          ? `Neighbors: ${neighbors.length} of ${totalNeighbors} (${split})`
          : `Neighbors: ${neighbors.length} (complete${includeInbound ? '' : ', outbound only'})`;
        if (!includeInbound && inboundTotal > 0) {
          summary += `; ${inboundTotal} inbound not listed (includeInbound)`;
        }
        if (outboundTotal + (includeInbound ? inboundTotal : 0) === 0) {
          const { name, nodeId, filePath } = input as Record<string, string | undefined>;
          const target = { name, nodeId, filePath, includeInbound, limit: 500 };
          const listed = (filters: NeighborFilters) =>
            getMonographNeighbors(db, { ...target, ...filters });
          const filters = {
            relationFilter: input.relationFilter as string | undefined,
            pathFilter: page.pathFilter,
          };
          summary = noNeighbors(listed, filters) ?? summary;
        }
        const lines = [symbolLine(root, ref(root), page), summary, ''];
        for (const n of neighbors) {
          const inbound = n.direction === 'inbound';
          // A guessed call (name only, #874) must not read as a resolved one.
          const guessed = n.relation === 'CALLS' && n.confidence === 'AMBIGUOUS' ? ', guessed' : '';
          const quote = QUOTED_RELATIONS.has(n.relation);
          const at = ref(n.node, quote && inbound ? root.name : undefined);
          const note = `(${n.relation}${guessed})`;
          lines.push(`  ${inbound ? '←' : '→'} ${symbolLine(n.node, at, page, { quote, note })}`);
        }
        const next = page.offset + rowsFor(page, NEIGHBOR_ROWS, scale);
        const left =
          Math.max(outboundTotal - next, 0) +
          (includeInbound ? Math.max(inboundTotal - next, 0) : 0);
        if (left > 0) {
          lines.push(
            `  … ${left} more: offset=${next}, or narrow with relationFilter or pathFilter`,
          );
        }
        return lines.join('\n');
      };
      return text(fitted(render));
    } finally {
      closeDb(db);
    }
  },
};

// ── monograph_get_node ────────────────────────────────────────────────────────

export const monographGetNodeTool: MCPTool = {
  name: 'monograph_get_node',
  description: 'Get a specific node by exact ID or name.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Node ID or name to look up' },
    },
    required: ['id'],
  },
  handler: async (input) => {
    const { openDb, closeDb, getNode, resolveNode, rowsBySymbolId } = await import(
      '@monoes/monograph'
    );
    const db = openDb(getDbPath(), { fileMustExist: true });
    try {
      let node = getNode(db, input.id as string);
      if (!node) {
        const row =
          db.prepare('SELECT * FROM nodes WHERE name = ? LIMIT 1').get(input.id) ??
          rowsBySymbolId(db, input.id as string)[0];
        if (row) node = row as NonNullable<ReturnType<typeof getNode>>;
      }
      if (!node) {
        const { row: found, candidates } = resolveNode(db, { name: input.id as string });
        if (candidates.length > 0) return ambiguityResult(input.id as string, candidates);
        if (found) node = getNode(db, found.id as string);
      }
      if (!node) return text(`Node not found: ${input.id}`);
      return text(JSON.stringify(node, null, 2));
    } finally {
      closeDb(db);
    }
  },
};
