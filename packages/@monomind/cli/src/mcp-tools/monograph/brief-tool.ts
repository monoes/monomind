/**
 * monograph_brief — one call that turns a task description into a starting
 * packet: entry points with callers/callees/tests, covering docs, and the blast
 * radius of the best function or class among them.
 */

import { getProjectCwd, type MCPTool } from '../types.js';
import { sourceRootOf } from './index-location.js';
import { semanticEmbedder } from './semantic.js';
import { _isValidDb, getDbPath, noIndexResult, text } from './shared.js';
import { tierCounts, tierOf } from './test-lines.js';

const MAX_TASK_LEN = 16 * 1024;

/** Why callers of the blast radius may be missing; nothing when none are expected. */
const incomplete = (impact: { possiblyIncomplete: boolean; overrides?: string[] }): string => {
  if (!impact.possiblyIncomplete) return '';
  const why = impact.overrides?.length
    ? `overrides ${impact.overrides[0]}`
    : 'imports with no call traced';
  return `, possibly incomplete (${why})`;
};

const loc = (n: { filePath?: string; startLine?: number }): string =>
  n.filePath ? (n.startLine != null ? `${n.filePath}:${n.startLine}` : n.filePath) : '';

export const monographBriefTool: MCPTool = {
  name: 'monograph_brief',
  description:
    'Task in plain words → best code entry points with callers, callees and tests, covering docs, and the blast radius (risk, files, tests to run) of the best function or class. Use instead of chaining suggest, context and impact.',
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'Task in plain words' },
      entryPoints: { type: 'number', description: 'Default 5, max 10' },
      docs: { type: 'number', description: 'Default 3, max 10' },
    },
    required: ['task'],
  },
  handler: async (input) => {
    const dbPath = getDbPath();
    if (!_isValidDb(dbPath)) return noIndexResult();
    const raw = typeof input.task === 'string' ? input.task.trim() : '';
    if (!raw) return text('monograph_brief needs a task description.');
    const task = raw.slice(0, MAX_TASK_LEN);
    const clamp = (v: unknown, dflt: number) =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), 10) : dflt;

    const { openDb, closeDb, getMonographBrief, testCommands } = await import('@monoes/monograph');
    const db = openDb(dbPath, { fileMustExist: true });
    try {
      const brief = await getMonographBrief(db, task, {
        embedder: await semanticEmbedder(db, dbPath),
        entryPoints: clamp(input.entryPoints, 5),
        docs: clamp(input.docs, 3),
      });
      const lines: string[] = [`Brief for: ${task}`, ''];

      if (!brief.relevant) {
        lines.push(
          'No relevant match: nothing in the graph is about this task (the closest hits shared too few of its words). ' +
            'Rephrase with identifiers or filenames, or this concept may not exist in the code yet.',
        );
      } else if (brief.entryPoints.length === 0) {
        lines.push(
          'No code matches. Try identifiers or filenames from the codebase, or monograph_query with scope "docs".',
        );
      } else {
        lines.push(`Entry points (${brief.entryPoints.length}):`);
        for (const e of brief.entryPoints) {
          lines.push(
            `  [${e.node.label}] ${e.node.name}  ${loc(e.node)}  (score ${e.relevance.toFixed(2)})`,
          );
          if (e.callers.length)
            lines.push(`      called by: ${e.callers.map((n) => n.name).join(', ')}`);
          if (e.callees.length)
            lines.push(`      calls: ${e.callees.map((n) => n.name).join(', ')}`);
          if (e.tests.length)
            lines.push(
              `      tests: ${e.tests.slice(0, 3).join(', ')}${e.tests.length > 3 ? ` (+${e.tests.length - 3})` : ''}`,
            );
        }
      }

      if (brief.docs.length > 0) {
        lines.push('', `Docs (${brief.docs.length}):`);
        for (const d of brief.docs) lines.push(`  [${d.label}] ${d.name}  ${loc(d)}`);
      }

      if (brief.impact) {
        const i = brief.impact;
        lines.push(
          '',
          `Blast radius of ${i.name}: risk ${i.riskLevel} (${i.riskScore.toFixed(2)}), ${i.affectedFiles.length} files${incomplete(i)}`,
        );
        if (i.rankedTests.length > 0) {
          const shown = i.rankedTests.slice(0, 8);
          const listed = shown.map((t) => `${t.filePath} [${tierOf(t)}]`).join(', ');
          lines.push(
            `  tests to run (${i.rankedTests.length}: ${tierCounts(i.rankedTests)}): ${listed}${i.rankedTests.length > 8 ? ' …' : ''}`,
          );
          const files = shown.map((t) => t.filePath);
          const { commands } = testCommands(sourceRootOf(getProjectCwd()), files);
          lines.push(...commands.map((c) => `  run: ${c}`));
        } else {
          lines.push('  tests to run: none found by static analysis');
        }
      }

      return text(lines.join('\n'));
    } finally {
      closeDb(db);
    }
  },
};
