/**
 * JSON Schema `outputSchema` definitions for the highest-frequency MCP tools
 * (`monograph_brief`, `monograph_impact`, `knowledge_search`, `pick`).
 *
 * Validated at runtime by `mcp-output-schema-contract.test.ts` so schemas and
 * `structuredContent` payloads never drift.
 */

import type { MCPToolOutputSchema } from './types.js';

export const MONOGRAPH_BRIEF_OUTPUT_SCHEMA: MCPToolOutputSchema = {
  type: 'object',
  properties: {
    message: { type: 'string' },
    task: { type: 'string' },
    relevant: { type: 'boolean' },
    entryPoints: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          label: { type: 'string' },
          filePath: { type: 'string' },
          startLine: { type: 'number' },
          relevance: { type: 'number' },
          callers: { type: 'array', items: { type: 'string' } },
          callees: { type: 'array', items: { type: 'string' } },
          tests: { type: 'array', items: { type: 'string' } },
        },
        required: ['name', 'label', 'relevance', 'callers', 'callees', 'tests'],
      },
    },
    docs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          label: { type: 'string' },
          filePath: { type: 'string' },
          startLine: { type: 'number' },
        },
        required: ['name', 'label'],
      },
    },
    impact: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        riskLevel: { type: 'string' },
        riskScore: { type: 'number' },
        affectedFiles: { type: 'array', items: { type: 'string' } },
        rankedTests: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              filePath: { type: 'string' },
              tier: { type: 'string' },
            },
            required: ['filePath'],
          },
        },
        possiblyIncomplete: { type: 'boolean' },
      },
      required: ['name', 'riskLevel', 'riskScore', 'affectedFiles', 'rankedTests'],
    },
  },
  anyOf: [{ required: ['task', 'relevant', 'entryPoints', 'docs'] }, { required: ['message'] }],
};

export const MONOGRAPH_IMPACT_OUTPUT_SCHEMA: MCPToolOutputSchema = {
  type: 'object',
  properties: {
    message: { type: 'string' },
    symbol: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        label: { type: 'string' },
        filePath: { type: 'string' },
        startLine: { type: 'number' },
      },
      required: ['id', 'name', 'label'],
    },
    riskLevel: { type: 'string' },
    riskScore: { type: 'number' },
    possiblyIncomplete: { type: 'boolean' },
    affectedFiles: { type: 'array', items: { type: 'string' } },
    callerCount: { type: 'number' },
    callers: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          label: { type: 'string' },
          filePath: { type: 'string' },
          startLine: { type: 'number' },
          depth: { type: 'number' },
          via: { type: 'string' },
        },
        required: ['id', 'name', 'label', 'depth'],
      },
    },
    rankedTests: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          tier: { type: 'string' },
        },
        required: ['filePath'],
      },
    },
    overrides: { type: 'array', items: { type: 'string' } },
  },
  anyOf: [
    {
      required: [
        'symbol',
        'riskLevel',
        'riskScore',
        'possiblyIncomplete',
        'affectedFiles',
        'callerCount',
        'callers',
        'rankedTests',
      ],
    },
    { required: ['message'] },
  ],
};

export const KNOWLEDGE_SEARCH_OUTPUT_SCHEMA: MCPToolOutputSchema = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    count: { type: 'number' },
    routing: {
      type: 'object',
      properties: {
        surfaces: { type: 'array', items: { type: 'string' } },
        store: { type: 'string', enum: ['project', 'global', 'all'] },
        confident: { type: 'boolean' },
        codeQuery: { type: 'boolean' },
      },
      required: ['surfaces', 'store', 'confident', 'codeQuery'],
    },
    retrieval: { type: 'object' },
    quotedMaterial: {
      type: 'object',
      properties: {
        open: { type: 'string' },
        notice: { type: 'string' },
      },
      required: ['open', 'notice'],
    },
    results: { type: 'array', items: { type: 'object' } },
    quotedMaterialEnd: { type: 'string' },
    excerpts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          filePath: { type: 'string' },
          chunkIndex: { type: 'number' },
          score: { type: 'number' },
          global: { type: 'boolean' },
        },
        required: ['id', 'filePath', 'chunkIndex', 'global'],
      },
    },
    storeErrors: { type: 'array', items: { type: 'string' } },
    graphSources: { type: 'object' },
  },
  required: ['success', 'count', 'routing', 'retrieval', 'results', 'excerpts'],
};

export const PICK_OUTPUT_SCHEMA: MCPToolOutputSchema = {
  type: 'object',
  properties: {
    agents: {
      type: 'object',
      properties: {
        method: { type: 'string' },
        confident: { type: 'boolean' },
        ranked: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              score: { type: 'number' },
            },
            required: ['id'],
          },
        },
      },
      required: ['method', 'confident', 'ranked'],
    },
    skills: {
      type: 'object',
      properties: {
        method: { type: 'string' },
        confident: { type: 'boolean' },
        ranked: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              invoke: { type: 'string' },
              score: { type: 'number' },
            },
            required: ['id'],
          },
        },
      },
      required: ['method', 'confident', 'ranked'],
    },
    summary: { type: 'string' },
    confident: { type: 'boolean' },
  },
  required: ['agents', 'skills', 'summary', 'confident'],
};
