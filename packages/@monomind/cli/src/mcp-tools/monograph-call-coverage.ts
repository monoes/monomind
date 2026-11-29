/**
 * monograph_impact and monograph_context say when call edges are not extracted,
 * or only in part, for the queried symbol's language (#883).
 */

import { getDbPath } from './monograph/shared.js';
import type { MCPTool, MCPToolResult } from './types.js';

const ANSWERS_ABOUT_CALLS = new Set(['monograph_impact', 'monograph_context']);

async function noticeFor(input: Record<string, unknown>): Promise<string | null> {
  const { openDb, closeDb, getCallCoverageNotice } = await import('@monoes/monograph');
  const given = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const db = openDb(getDbPath(), { fileMustExist: true });
  try {
    return getCallCoverageNotice(db, {
      name: given(input.name),
      filePath: given(input.filePath),
      nodeId: given(input.nodeId),
    });
  } finally {
    closeDb(db);
  }
}

export function withCallCoverageNotice(tool: MCPTool): MCPTool {
  if (!ANSWERS_ABOUT_CALLS.has(tool.name)) return tool;
  return {
    ...tool,
    handler: async (input, context) => {
      const result = (await tool.handler(input, context)) as MCPToolResult;
      // An error answers nothing about the symbol, and may mean there is no index.
      if (result.isError) return result;
      const notice = await noticeFor(input);
      const [first, ...rest] = result.content;
      if (!notice || !first) return result;
      return { ...result, content: [{ ...first, text: `${first.text}\n\n${notice}` }, ...rest] };
    },
  };
}
