import type { PipelineContext, PipelinePhase } from '../types.js';
import type { ParseOutput } from './parse.js';
import { extractVariables, variableToNode } from './variables.js';

export interface VariablesOutput {
  variableCount: number;
}

/** The regex reads JavaScript declarations; anywhere else it invents symbols (#870). */
const JS_TS_FILE = /\.[cm]?[jt]sx?$/i;

export const variablesPhase: PipelinePhase<VariablesOutput> = {
  name: 'variables',
  deps: ['parse'],
  async execute(ctx: PipelineContext, deps: Map<string, unknown>): Promise<VariablesOutput> {
    if (ctx.allFilesCached) return { variableCount: 0 };
    const { fileContents } = deps.get('parse') as ParseOutput;

    const stmt = ctx.db.prepare(`
      INSERT OR IGNORE INTO nodes (id, label, name, norm_label, file_path, start_line, end_line, is_exported)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let variableCount = 0;
    for (const [filePath, source] of fileContents) {
      if (!JS_TS_FILE.test(filePath)) continue;
      const vars = extractVariables(source, filePath);
      for (const v of vars) {
        const node = variableToNode(v);
        stmt.run(
          node.id,
          node.label,
          node.name,
          node.normLabel ?? node.name.toLowerCase(),
          node.filePath ?? null,
          node.startLine ?? null,
          node.endLine ?? null,
          node.isExported ? 1 : 0,
        );
        variableCount++;
      }
    }

    return { variableCount };
  },
};
