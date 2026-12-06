/**
 * Monograph MCP Tools — monograph_query and monograph_suggest.
 * Extracted from query-tools.ts. The reads run in the read worker (#880).
 */

import { semanticDegradedNote } from '../../utils/stale-runtimes.js';
import type { MCPTool } from '../types.js';
import { cappedQuery, cappedTask } from './query-reads.js';
import { readIndex, workerEmbeddingReads } from './read-client.js';
import { semanticEmbedder } from './semantic.js';
import { _isValidDb, getDbPath, noIndexResult, text } from './shared.js';

/**
 * The query vector for `text`, computed here where the model lives; undefined
 * when search is lexical (no model, nothing embedded) or the model failed.
 */
async function queryVector(dbPath: string, raw: string): Promise<Float32Array | undefined> {
  const q = typeof raw === 'string' ? raw.trim() : '';
  if (!q) return undefined;
  const embedder = await semanticEmbedder(workerEmbeddingReads(dbPath), dbPath);
  if (!embedder) return undefined;
  try {
    return await embedder.embedQuery(q);
  } catch {
    return undefined; // searched by keyword, as when the model fails inside the search
  }
}

// ── monograph_query ───────────────────────────────────────────────────────────

export const monographQueryTool: MCPTool = {
  name: 'monograph_query',
  description:
    'Search the code knowledge graph: BM25 over names and symbol summaries, with LIKE/fuzzy fallback (mode=bm25: BM25 only). Higher score = better. Returns nodes with file:line.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search terms' },
      limit: { type: 'number', description: 'Max results (default 20)' },
      label: { type: 'string', description: 'Filter by node type: Class, Function, Method, etc.' },
      mode: {
        type: 'string',
        enum: ['bm25', 'hybrid'],
        description: 'Retrieval mode (default: hybrid)',
      },
      scope: {
        type: 'string',
        enum: ['auto', 'code', 'docs', 'agents', 'all'],
        description:
          'auto (default): code first, then docs; agent questions list agents first. Others restrict.',
      },
      expandNeighbors: {
        type: 'boolean',
        description: 'Add callers, containers and callees as supporting context (default true)',
      },
      damping: {
        type: 'number',
        description: 'Share of a hit score a caller inherits, 0-1 (default 0.5)',
      },
      tokenBudget: {
        type: 'number',
        description: 'Drop lowest-scored results beyond about this many tokens',
      },
    },
    required: ['query'],
  },
  handler: async (input) => {
    const dbPath = getDbPath();
    if (!_isValidDb(dbPath)) return noIndexResult();
    const vector = await queryVector(dbPath, cappedQuery(input.query));
    const { value, note } = await readIndex('query', { dbPath, input, vector });
    return text(`${value}${semanticDegradedNote()}${note}`);
  },
};

// ── monograph_suggest ─────────────────────────────────────────────────────────

export const monographSuggestTool: MCPTool = {
  name: 'monograph_suggest',
  description: 'Suggest where to start: the nodes (file:line) most relevant to task=.',
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'Task in plain words' },
      limit: { type: 'number', description: 'Max nodes (default 10)' },
      checkStaleness: {
        type: 'boolean',
        description: 'Rebuild in the background when the index is not at HEAD (default true)',
      },
    },
  },
  handler: async (input) => {
    const dbPath = getDbPath();
    if (!_isValidDb(dbPath)) return noIndexResult();
    const vector = await queryVector(dbPath, cappedTask(input.task));
    const { value, note } = await readIndex('suggest', { dbPath, input, vector });
    return text(`${value}${note}`);
  },
};
