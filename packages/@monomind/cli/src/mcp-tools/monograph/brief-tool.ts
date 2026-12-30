/**
 * monograph_brief — one call that turns a task description into a starting
 * packet: entry points with callers/callees/tests, covering docs, and the blast
 * radius of the best function or class among them.
 */

import { MONOGRAPH_BRIEF_OUTPUT_SCHEMA } from '../output-schemas.js';
import { getProjectCwd, type MCPTool } from '../types.js';
import { fitToBudget } from './brief-budget.js';
import { briefParts } from './brief-render.js';
import { sourceRootOf } from './index-location.js';
import { semanticEmbedder } from './semantic.js';
import { _isValidDb, getDbPath, messageResult, noIndexResult, text } from './shared.js';
import { tierOf } from './test-lines.js';

const MAX_TASK_LEN = 16 * 1024;

const clampBudget = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) || 1 : undefined;

export const monographBriefTool: MCPTool = {
  name: 'monograph_brief',
  description:
    'Task in plain words → best code entry points (signature, callers, callees, tests), covering docs, and blast radius (risk, files, tests to run) of the best function or class. Use instead of chaining suggest, context and impact.',
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'Task in plain words' },
      entryPoints: { type: 'number', description: 'Default 5, max 10' },
      docs: { type: 'number', description: 'Default 3, max 10' },
      tokenBudget: { type: 'number', description: 'Cap the answer at about this many tokens' },
    },
    required: ['task'],
  },
  outputSchema: MONOGRAPH_BRIEF_OUTPUT_SCHEMA,
  _meta: { 'anthropic/alwaysLoad': true },
  handler: async (input) => {
    const dbPath = getDbPath();
    if (!_isValidDb(dbPath)) return noIndexResult();
    const raw = typeof input.task === 'string' ? input.task.trim() : '';
    if (!raw) return messageResult('monograph_brief needs a task description.');
    const task = raw.slice(0, MAX_TASK_LEN);
    const clamp = (v: unknown, dflt: number) =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), 10) : dflt;

    const budget = clampBudget(input.tokenBudget);

    const { openDb, closeDb, getMonographBrief, symbolRefs, testCommands } = await import(
      '@monoes/monograph'
    );
    const db = openDb(dbPath, { fileMustExist: true });
    try {
      const brief = await getMonographBrief(db, task, {
        embedder: await semanticEmbedder(db, dbPath),
        entryPoints: clamp(input.entryPoints, 5),
        docs: clamp(input.docs, 3),
      });
      const source = sourceRootOf(getProjectCwd());
      const parts = briefParts(brief, {
        ref: symbolRefs(db, source),
        commandsFor: (files) => testCommands(source, files).commands,
        budgeted: budget !== undefined,
      });
      const structuredContent: Record<string, unknown> = {
        task: brief.task,
        relevant: brief.relevant,
        entryPoints: brief.entryPoints.map((e) => ({
          name: e.node.name,
          label: e.node.label,
          ...(typeof e.node.filePath === 'string' ? { filePath: e.node.filePath } : {}),
          ...(typeof e.node.startLine === 'number' ? { startLine: e.node.startLine } : {}),
          relevance: e.relevance,
          callers: e.callers.map((n) => n.name),
          callees: e.callees.map((n) => n.name),
          tests: e.tests,
        })),
        docs: brief.docs.map((d) => ({
          name: d.name,
          label: d.label,
          ...(typeof d.filePath === 'string' ? { filePath: d.filePath } : {}),
          ...(typeof d.startLine === 'number' ? { startLine: d.startLine } : {}),
        })),
        ...(brief.impact
          ? {
              impact: {
                name: brief.impact.name,
                riskLevel: brief.impact.riskLevel,
                riskScore: brief.impact.riskScore,
                affectedFiles: brief.impact.affectedFiles,
                rankedTests: brief.impact.rankedTests.map((t) => ({
                  filePath: t.filePath,
                  tier: tierOf(t),
                })),
                ...(brief.impact.possiblyIncomplete !== undefined
                  ? { possiblyIncomplete: brief.impact.possiblyIncomplete }
                  : {}),
              },
            }
          : {}),
      };
      return { ...text(fitToBudget(parts, budget)), structuredContent };
    } finally {
      closeDb(db);
    }
  },
};
