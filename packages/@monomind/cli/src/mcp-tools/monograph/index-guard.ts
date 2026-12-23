/**
 * The one wrapper every index-reading monograph tool goes through (#879): an
 * explicit "no index" error instead of an answer from nothing, and a note on
 * any answer the caller should not take at face value.
 */

import { existsSync } from 'node:fs';
import type { MCPTool, MCPToolResult } from '../types.js';
import { getProjectCwd } from '../types.js';
import { freshnessLine } from './freshness.js';
import { resolveIndex, sharedIndexNotice } from './index-location.js';
import { getDbPath, noIndexResult } from './shared.js';

/** Tools that do not read the current project's index. */
const NOT_INDEX_READERS = new Set([
  'monograph_build',
  'monograph_watch',
  'monograph_watch_stop',
  'monograph_inject_context',
  'monograph_list_repos',
  'monograph_group_list',
  'monograph_group_query',
  'monograph_group_sync',
  'monograph_group_contracts',
  'monograph_group_status',
]);

/** Tools that describe a missing or never-built index themselves. */
const REPORTS_MISSING = new Set([
  'monograph_doctor',
  'monograph_health',
  'monograph_staleness',
  'monograph_stats',
  'monograph_dead_code',
]);

/** Tools whose answer is itself a freshness report. */
const REPORTS_FRESHNESS = new Set(['monograph_doctor', 'monograph_health', 'monograph_staleness']);

/** The argument naming the repository, for the tools that take one. */
const REPO_ARGUMENT: Record<string, string> = {
  monograph_staleness: 'path',
  monograph_dead_code: 'path',
  monograph_install_skills: 'repoPath',
};

function isJson(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

/** Append to the prose; a JSON answer gets a block of its own so it still parses. */
function withNotice(result: unknown, notice: string): unknown {
  const envelope = result as MCPToolResult;
  if (!Array.isArray(envelope?.content)) return result;
  const [first, ...rest] = envelope.content;
  const prose = first?.type === 'text' && !isJson(first.text ?? '');
  return {
    ...envelope,
    content: prose
      ? [{ ...first, text: `${first.text}\n\n${notice}` }, ...rest]
      : [...envelope.content, { type: 'text', text: notice }],
  };
}

export function guardIndexTool(tool: MCPTool): MCPTool {
  if (NOT_INDEX_READERS.has(tool.name)) return tool;
  return {
    ...tool,
    handler: async (input, context) => {
      const argument = input?.[REPO_ARGUMENT[tool.name] ?? ''];
      const repo = typeof argument === 'string' ? argument : getProjectCwd();
      const location = await resolveIndex(repo);
      // A database nobody built would answer "not found" for everything.
      if (!location && existsSync(getDbPath(repo)) && !REPORTS_MISSING.has(tool.name)) {
        return noIndexResult(repo);
      }
      // The note does not depend on the answer: check while the tool reads.
      const freshness =
        location && !REPORTS_FRESHNESS.has(tool.name)
          ? freshnessLine(repo, location, input?.checkStaleness !== false)
          : null;
      let result: unknown;
      try {
        result = await tool.handler(input, context);
      } catch (err) {
        if (!location && !existsSync(getDbPath(repo))) return noIndexResult(repo);
        throw err;
      }
      if (!location) return result;
      const notes: string[] = [];
      if (location.shared) notes.push(await sharedIndexNotice(repo, location));
      const line = await freshness;
      if (line) notes.push(line);
      return notes.length > 0 ? withNotice(result, notes.join('\n')) : result;
    },
  };
}
